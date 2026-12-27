#!/usr/bin/env python3
"""Loopback-only Android Emulator bridge for RunEverything.

The agent runs on the user's Windows/Fedora host, never in Docker. It accepts
only one AVD, downloads an APK through the API's one-time upload capability,
keeps guest networking disabled, and exposes PNG screenshots plus constrained
touch/keyboard input to the trusted RunEverything Pages origin.
"""
from __future__ import annotations

import argparse
import hmac
import json
import os
import platform
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

FILE_ID = re.compile(r"^[a-f0-9]{32}$")
PACKAGE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$")
COMPONENT = re.compile(r"^[A-Za-z0-9_.]+/[A-Za-z0-9_.$]+$")
DEFAULT_ORIGIN = "https://ftrevino739-ctrl.github.io"
MAX_REQUEST_BYTES = 64 * 1024
MAX_APK_BYTES = 512 * 1024 * 1024
SCREENSHOT_LIMIT = 12 * 1024 * 1024
SERIAL = "emulator-5554"


def sdk_root() -> Path:
    configured = os.environ.get("ANDROID_SDK_ROOT") or os.environ.get("ANDROID_HOME")
    if configured:
        return Path(configured).expanduser().resolve()
    if platform.system() == "Windows":
        local = os.environ.get("LOCALAPPDATA")
        if not local:
            raise RuntimeError("Set ANDROID_SDK_ROOT to your Android SDK directory.")
        return Path(local) / "Android" / "Sdk"
    return Path.home() / "Android" / "Sdk"


def find_tool(root: Path, relative: str) -> Path:
    candidate = root / relative
    if platform.system() == "Windows" and not candidate.suffix:
        candidate = candidate.with_suffix(".exe")
    if not candidate.is_file():
        raise RuntimeError(f"Android SDK tool is missing: {candidate}")
    return candidate


def checked_run(args: list[str], *, timeout: int = 30, binary: bool = False) -> bytes | str:
    result = subprocess.run(args, capture_output=True, timeout=timeout, check=False)
    if result.returncode:
        detail = (result.stderr or result.stdout or b"").decode("utf-8", "replace")[-1800:]
        raise RuntimeError(f"{Path(args[0]).name} failed ({result.returncode}): {detail}")
    return result.stdout if binary else result.stdout.decode("utf-8", "replace").strip()


def validate_api_url(value: str) -> str:
    parsed = urlsplit(value)
    if (
        parsed.scheme != "http"
        or parsed.hostname not in {"127.0.0.1", "localhost"}
        or parsed.username or parsed.password
        or parsed.query or parsed.fragment
        or parsed.path not in {"", "/"}
    ):
        raise ValueError("API URL must be a plain HTTP loopback origin, such as http://127.0.0.1:8000.")
    return value.rstrip("/")


class AndroidRuntime:
    def __init__(self, api_url: str, avd_name: str, boot_timeout: int, allow_network: bool = False):
        self.api_url = validate_api_url(api_url)
        self.avd_name = avd_name
        self.boot_timeout = boot_timeout
        self.allow_network = bool(allow_network)
        self.sdk = sdk_root()
        self.emulator = find_tool(self.sdk, "emulator/emulator")
        self.adb = find_tool(self.sdk, "platform-tools/adb")
        self.lock = threading.RLock()
        self.shutdown_event = threading.Event()
        self.session: dict[str, Any] | None = None

    def network_status(self) -> str:
        if getattr(self, "allow_network", False):
            return "guest-network-enabled; no-egress-filter; trusted-apks-only"
        return "wifi-mobile-radios-disabled; ethernet-egress-unverified; no-host-firewall"

    def configure_guest_network(self) -> str:
        """Keep guest networking off unless the local owner explicitly opts in."""
        if getattr(self, "allow_network", False):
            self._adb("shell", "settings", "put", "global", "airplane_mode_on", "0")
            self._adb("shell", "svc", "wifi", "enable")
            self._adb("shell", "svc", "data", "enable")
        else:
            self._adb("shell", "svc", "wifi", "disable")
            self._adb("shell", "svc", "data", "disable")
            self._adb("shell", "settings", "put", "global", "airplane_mode_on", "1")
        return self.network_status()

    def health(self) -> dict[str, Any]:
        missing = []
        if not self.emulator.is_file():
            missing.append(str(self.emulator))
        if not self.adb.is_file():
            missing.append(str(self.adb))
        if not missing:
            try:
                avds = checked_run([str(self.emulator), "-list-avds"], timeout=10).splitlines()
                if self.avd_name not in {line.strip() for line in avds}:
                    missing.append(f"AVD {self.avd_name} is not installed")
            except (OSError, RuntimeError, subprocess.TimeoutExpired) as exc:
                missing.append(str(exc))
        return {
            "available": not missing,
            "runtime": "android-emulator",
            "status": "ready" if not missing else "not-ready",
            "avd": self.avd_name,
            "session_active": self.session is not None,
            "missing": missing,
            "network": self.network_status(),
        }

    def _adb(self, *args: str, timeout: int = 30, binary: bool = False):
        return checked_run([str(self.adb), "-s", SERIAL, *args], timeout=timeout, binary=binary)

    def _download_apk(self, file_id: str, token: str, destination: Path) -> None:
        request = urllib.request.Request(
            f"{self.api_url}/api/files/{file_id}/apk",
            headers={"Authorization": f"Bearer {token}", "Cache-Control": "no-store"},
            method="GET",
        )
        total = 0
        try:
            with urllib.request.urlopen(request, timeout=30) as response, destination.open("xb") as output:
                if response.status != 200:
                    raise RuntimeError("The local API rejected the one-time APK capability.")
                declared = response.headers.get("Content-Length")
                if declared and (not declared.isdigit() or int(declared) > MAX_APK_BYTES):
                    raise RuntimeError("The staged APK exceeds the 512 MB host-agent limit.")
                while True:
                    chunk = response.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_APK_BYTES:
                        raise RuntimeError("The staged APK exceeds the 512 MB host-agent limit.")
                    output.write(chunk)
        except urllib.error.HTTPError as exc:
            raise RuntimeError(
                "The staged APK could not be retrieved. Upload it again if its one-time token expired."
            ) from exc
        if total == 0:
            raise RuntimeError("The API returned an empty APK.")

    def create_session(self, file_id: str, token: str, package: str) -> dict[str, Any]:
        if not FILE_ID.fullmatch(file_id) or not 32 <= len(token) <= 128 or not PACKAGE.fullmatch(package):
            raise ValueError("Invalid APK capability or Android package name.")
        with self.lock:
            if self.session is not None:
                raise RuntimeError("Only one Android Emulator session is allowed at a time.")
            active = checked_run([str(self.adb), "devices"], timeout=10)
            if any(line.startswith("emulator-") and "\tdevice" in line for line in active.splitlines()):
                raise RuntimeError("Another Android Emulator is already running. Stop it before starting RunEverything.")
            temp_dir = Path(tempfile.mkdtemp(prefix="runeverything-android-"))
            apk_path = temp_dir / "application.apk"
            log_path = temp_dir / "emulator.log"
            log = log_path.open("wb")
            process = None
            try:
                self._download_apk(file_id, token, apk_path)
                process = subprocess.Popen(
                    [
                        str(self.emulator), "-avd", self.avd_name, "-port", "5554",
                        "-no-window", "-no-audio", "-no-boot-anim", "-no-snapshot",
                        "-wipe-data", "-gpu", "swiftshader_indirect",
                        "-memory", "1536", "-cores", "2",
                        "-camera-back", "none", "-camera-front", "none",
                    ],
                    stdin=subprocess.DEVNULL,
                    stdout=log,
                    stderr=subprocess.STDOUT,
                )
                checked_run([str(self.adb), "start-server"], timeout=20)
                deadline = time.monotonic() + self.boot_timeout
                booted = False
                while time.monotonic() < deadline:
                    if process.poll() is not None:
                        raise RuntimeError(f"Android Emulator stopped during boot. Log: {log_path}")
                    try:
                        state = checked_run([str(self.adb), "-s", SERIAL, "get-state"], timeout=5)
                        complete = self._adb("shell", "getprop", "sys.boot_completed", timeout=5)
                        if state == "device" and complete == "1":
                            booted = True
                            break
                    except (RuntimeError, subprocess.TimeoutExpired):
                        pass
                    time.sleep(3)
                if not booted:
                    raise RuntimeError(f"Android Emulator did not boot within {self.boot_timeout} seconds. Log: {log_path}")
                network_status = self.configure_guest_network()
                self._adb("install", "-r", "-t", str(apk_path), timeout=180)
                resolved = self._adb(
                    "shell", "cmd", "package", "resolve-activity", "--brief",
                    "-c", "android.intent.category.LAUNCHER", package,
                )
                candidates = [line.strip() for line in resolved.splitlines() if "/" in line]
                if not candidates or not COMPONENT.fullmatch(candidates[-1]):
                    raise RuntimeError("Android Package Manager did not find a launcher activity for this APK.")
                session = {
                    "id": uuid.uuid4().hex,
                    "token": __import__("secrets").token_urlsafe(32),
                    "package": package,
                    "component": candidates[-1],
                    "process": process,
                    "log": log,
                    "log_path": log_path,
                    "directory": temp_dir,
                    "pointer": None,
                    "created": time.time(),
                    "last_activity": time.time(),
                }
                self.session = session
                return {
                    "id": session["id"],
                    "session_token": session["token"],
                    "applications": [{"id": package, "name": package}],
                    "runtime": "Android Emulator",
                    "network": network_status,
                    "warning": "Internet access is unrestricted when enabled; only run APKs you trust.",
                }
            except Exception:
                if process is not None:
                    try:
                        process.terminate()
                        process.wait(timeout=5)
                    except (OSError, subprocess.TimeoutExpired):
                        process.kill()
                log.close()
                shutil.rmtree(temp_dir, ignore_errors=True)
                raise

    def _require(self, session_id: str, authorization: str) -> dict[str, Any]:
        session = self.session
        supplied = authorization.removeprefix("Bearer ").strip()
        if (
            session is None or session_id != session["id"]
            or not supplied or not hmac.compare_digest(supplied, session["token"])
        ):
            raise PermissionError("Android session is invalid or expired.")
        return session

    def applications(self, session_id: str, authorization: str) -> dict[str, Any]:
        with self.lock:
            session = self._require(session_id, authorization)
            return {"applications": [{"id": session["package"], "name": session["package"]}]}

    def launch(self, session_id: str, authorization: str, application_id: str) -> dict[str, Any]:
        with self.lock:
            session = self._require(session_id, authorization)
            session["last_activity"] = time.time()
            if application_id != session["package"]:
                raise ValueError("Application is not part of this Android session.")
            self._adb("shell", "am", "start", "-n", session["component"], timeout=30)
            return {"started": True, "application_id": application_id}

    def screen(self, session_id: str, authorization: str) -> bytes:
        with self.lock:
            self._require(session_id, authorization)
            image = self._adb("exec-out", "screencap", "-p", timeout=20, binary=True)
            if not image.startswith(b"\x89PNG\r\n\x1a\n") or len(image) > SCREENSHOT_LIMIT:
                raise RuntimeError("Android Emulator returned an invalid or oversized screenshot.")
            return image

    def input(self, session_id: str, authorization: str, kind: str, payload: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            session = self._require(session_id, authorization)
            session["last_activity"] = time.time()
            if kind == "move":
                x, y = payload.get("x"), payload.get("y")
                if type(x) is not int or type(y) is not int or not (0 <= x <= 719 and 0 <= y <= 1279):
                    raise ValueError("Touch coordinates are outside the Android viewport.")
                if session["pointer"] is not None:
                    session["pointer"]["current"] = (x, y)
                return {"accepted": True}
            if kind == "button":
                action = payload.get("action")
                x, y = payload.get("x"), payload.get("y")
                if type(x) is not int or type(y) is not int or not (0 <= x <= 719 and 0 <= y <= 1279):
                    raise ValueError("Touch coordinates are outside the Android viewport.")
                if action == "down":
                    session["pointer"] = {"start": (x, y), "current": (x, y)}
                elif action == "up" and session["pointer"] is not None:
                    start = session["pointer"]["start"]
                    end = session["pointer"]["current"]
                    session["pointer"] = None
                    distance = abs(end[0] - start[0]) + abs(end[1] - start[1])
                    if distance > 24:
                        self._adb("shell", "input", "swipe", str(start[0]), str(start[1]), str(end[0]), str(end[1]), "300")
                    else:
                        self._adb("shell", "input", "tap", str(x), str(y))
                return {"accepted": True}
            if kind == "text":
                value = payload.get("text")
                if not isinstance(value, str) or len(value) > 256 or not re.fullmatch(r"[A-Za-z0-9 _.,@:/+\-]*", value):
                    raise ValueError("Text contains unsupported characters.")
                self._adb("shell", "input", "text", value.replace(" ", "%s"))
                return {"accepted": True}
            if kind == "key":
                value = payload.get("key")
                keys = {
                    "Return": "66", "Enter": "66", "Escape": "111", "BackSpace": "67",
                    "Delete": "112", "Tab": "61", "space": "62", "Left": "21",
                    "Right": "22", "Up": "19", "Down": "20", "Home": "3",
                    "End": "123", "Page_Up": "92", "Page_Down": "93",
                    "F5": "82", "F11": "122",
                }
                if value not in keys:
                    raise ValueError("This key is not supported by the Android input bridge.")
                self._adb("shell", "input", "keyevent", keys[value])
                return {"accepted": True}
        raise ValueError("Unsupported Android input operation.")

    def reap_expired_sessions(self, idle_timeout: int, max_age: int, interval: int = 15) -> None:
        """Stop abandoned AVDs even when the browser tab disappears."""
        while not self.shutdown_event.wait(interval):
            with self.lock:
                session = self.session
                expired = bool(session) and (
                    time.time() - session["last_activity"] >= idle_timeout
                    or time.time() - session["created"] >= max_age
                )
                credentials = (
                    (session["id"], session["token"]) if expired and session else None
                )
            if credentials:
                print(f"Android session {credentials[0]} expired; stopping AVD.")
                try:
                    self.stop(credentials[0], f"Bearer {credentials[1]}")
                except Exception as exc:
                    print(f"Android session cleanup failed: {exc}")

    def stop(self, session_id: str, authorization: str) -> dict[str, Any]:
        with self.lock:
            session = self._require(session_id, authorization)
            try:
                subprocess.run(
                    [str(self.adb), "-s", SERIAL, "emu", "kill"],
                    capture_output=True, timeout=10, check=False,
                )
            except (OSError, subprocess.TimeoutExpired):
                pass
            process = session["process"]
            try:
                process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
            session["log"].close()
            shutil.rmtree(session["directory"], ignore_errors=True)
            self.session = None
            return {"stopped": True, "cleaned": True}


class Handler(BaseHTTPRequestHandler):
    server_version = "RunEverythingAndroidAgent/1.0"

    def log_message(self, *_args):
        return

    @property
    def runtime(self) -> AndroidRuntime:
        return self.server.runtime  # type: ignore[attr-defined]

    def _origin_ok(self) -> bool:
        origin = self.headers.get("Origin", "")
        host = self.headers.get("Host", "")
        try:
            parsed = urlsplit(f"http://{host}")
            host_ok = (
                parsed.hostname in {"127.0.0.1", "localhost", "::1"}
                and parsed.port == self.server.server_port  # type: ignore[attr-defined]
                and parsed.username is None and parsed.password is None
                and parsed.path in {"", "/"} and not parsed.query and not parsed.fragment
            )
        except ValueError:
            host_ok = False
        return origin == self.server.allowed_origin and host_ok  # type: ignore[attr-defined]

    def _send(self, status: int, body: bytes, content_type: str = "application/json") -> None:
        self.send_response(status)
        if self._origin_ok():
            self.send_header("Access-Control-Allow-Origin", self.server.allowed_origin)  # type: ignore[attr-defined]
            self.send_header("Vary", "Origin")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _json(self, status: int, payload: dict[str, Any]) -> None:
        self._send(status, json.dumps(payload, separators=(",", ":")).encode(), "application/json")

    def _read_json(self) -> dict[str, Any]:
        length = self.headers.get("Content-Length", "")
        if not length.isdigit() or int(length) > MAX_REQUEST_BYTES:
            raise ValueError("Invalid or oversized JSON request.")
        value = json.loads(self.rfile.read(int(length)))
        if not isinstance(value, dict):
            raise ValueError("A JSON object is required.")
        return value

    def do_OPTIONS(self):
        if not self._origin_ok():
            self._json(403, {"detail": "Untrusted browser origin."})
            return
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", self.server.allowed_origin)  # type: ignore[attr-defined]
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        if self.headers.get("Access-Control-Request-Private-Network", "").lower() == "true":
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Vary", "Origin")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if not self._origin_ok():
            self._json(403, {"detail": "Untrusted browser origin."})
            return
        path = self.path.split("?", 1)[0]
        if path == "/health":
            self._json(200, self.runtime.health())
            return
        match = re.fullmatch(r"/sessions/([a-f0-9]{32})/(applications|screen)", path)
        if not match:
            self._json(404, {"detail": "Route not found."})
            return
        session_id, action = match.groups()
        try:
            if action == "applications":
                self._json(200, self.runtime.applications(session_id, self.headers.get("Authorization", "")))
            else:
                image = self.runtime.screen(session_id, self.headers.get("Authorization", ""))
                self._send(200, image, "image/png")
        except PermissionError as exc:
            self._json(401, {"detail": str(exc)})
        except (RuntimeError, OSError, subprocess.TimeoutExpired) as exc:
            self._json(502, {"detail": str(exc)[:1000]})

    def do_POST(self):
        if not self._origin_ok():
            self._json(403, {"detail": "Untrusted browser origin."})
            return
        path = self.path.split("?", 1)[0]
        try:
            payload = self._read_json()
            if path == "/sessions":
                result = self.runtime.create_session(
                    str(payload.get("file_id", "")),
                    str(payload.get("upload_token", "")),
                    str(payload.get("package_name", "")),
                )
                self._json(201, result)
                return
            match = re.fullmatch(r"/sessions/([a-f0-9]{32})/(launch|input/(button|move|text|key))", path)
            if not match:
                self._json(404, {"detail": "Route not found."})
                return
            session_id, action, input_kind = match.groups()
            authorization = self.headers.get("Authorization", "")
            if action == "launch":
                result = self.runtime.launch(session_id, authorization, str(payload.get("application_id", "")))
            else:
                result = self.runtime.input(session_id, authorization, input_kind, payload)
            self._json(200, result)
        except PermissionError as exc:
            self._json(401, {"detail": str(exc)})
        except json.JSONDecodeError:
            self._json(400, {"detail": "Malformed JSON request."})
        except (ValueError, RuntimeError, OSError, subprocess.TimeoutExpired, urllib.error.URLError) as exc:
            self._json(422, {"detail": str(exc)[:1000]})

    def do_DELETE(self):
        if not self._origin_ok():
            self._json(403, {"detail": "Untrusted browser origin."})
            return
        match = re.fullmatch(r"/sessions/([a-f0-9]{32})", self.path.split("?", 1)[0])
        if not match:
            self._json(404, {"detail": "Route not found."})
            return
        try:
            self._json(200, self.runtime.stop(match.group(1), self.headers.get("Authorization", "")))
        except PermissionError as exc:
            self._json(401, {"detail": str(exc)})
        except (RuntimeError, OSError, subprocess.TimeoutExpired) as exc:
            self._json(502, {"detail": str(exc)[:1000]})


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1", help="Must remain loopback-only.")
    parser.add_argument("--port", type=int, default=8011)
    parser.add_argument("--api-url", default=os.environ.get("RUNEVERYTHING_API_URL", "http://127.0.0.1:8000"))
    parser.add_argument("--origin", default=os.environ.get("RUNEVERYTHING_ALLOWED_ORIGIN", DEFAULT_ORIGIN))
    parser.add_argument("--avd-name", default="RunEverything_API_37")
    parser.add_argument("--boot-timeout", type=int, default=300)
    parser.add_argument("--allow-network", action="store_true", help="Enable guest Wi-Fi and mobile data. No egress firewall is provided; only use trusted APKs.")
    parser.add_argument("--idle-timeout", type=int, default=900, help="Stop a session after this many seconds without user input.")
    parser.add_argument("--max-session-age", type=int, default=3600, help="Hard session lifetime in seconds.")
    args = parser.parse_args()
    if args.host not in {"127.0.0.1", "::1", "localhost"}:
        parser.error("The Android host agent must bind to loopback only.")
    if not 1024 <= args.port <= 65535 or not 30 <= args.boot_timeout <= 900:
        parser.error("Port or boot timeout is outside the allowed range.")
    if not 60 <= args.idle_timeout <= 86400 or not 300 <= args.max_session_age <= 86400:
        parser.error("Session idle timeout and maximum age are outside the allowed range.")
    if not args.origin.startswith("https://") or urlsplit(args.origin).path not in {"", "/"}:
        parser.error("--origin must be an exact HTTPS origin without a path.")
    runtime = AndroidRuntime(args.api_url, args.avd_name, args.boot_timeout, allow_network=args.allow_network)
    watchdog = threading.Thread(
        target=runtime.reap_expired_sessions,
        args=(args.idle_timeout, args.max_session_age),
        daemon=True,
        name="RunEverything-session-cleanup",
    )
    watchdog.start()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.runtime = runtime  # type: ignore[attr-defined]
    server.allowed_origin = args.origin.rstrip("/")  # type: ignore[attr-defined]
    print(f"RunEverything Android host agent: http://{args.host}:{args.port}")
    print(f"Allowed browser origin: {server.allowed_origin}")
    print("One AVD only; guest networking disabled; Ctrl+C stops the agent.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        runtime.shutdown_event.set()
        if runtime.session:
            try:
                runtime.stop(runtime.session["id"], f"Bearer {runtime.session['token']}")
            except Exception:
                pass
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
