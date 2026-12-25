#!/usr/bin/env python3
"""Loopback-only experimental Darling bridge for RunEverything DMG images.

The agent stages a DMG through a one-time API capability, mounts it read-only
inside Darling, catalogs .app bundles, and exposes an Xvfb desktop as PNG plus
constrained input. Darling is not a security sandbox: only run trusted images.
"""
from __future__ import annotations

import argparse
import hmac
import json
import os
import plistlib
import re
import secrets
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
MAX_REQUEST_BYTES = 64 * 1024
MAX_DMG_BYTES = 512 * 1024 * 1024
MAX_SCREENSHOT_BYTES = 12 * 1024 * 1024
DEFAULT_ORIGIN = "https://ftrevino739-ctrl.github.io"


def validate_api_url(value: str) -> str:
    parsed = urlsplit(value)
    if (
        parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "localhost"}
        or parsed.username or parsed.password or parsed.query or parsed.fragment
        or parsed.path not in {"", "/"}
    ):
        raise ValueError("API URL must be a plain HTTP loopback origin, such as http://127.0.0.1:8000.")
    return value.rstrip("/")


def checked_run(args: list[str], *, timeout: int = 30, binary: bool = False, env=None):
    result = subprocess.run(args, capture_output=True, timeout=timeout, check=False, env=env)
    if result.returncode:
        detail = (result.stderr or result.stdout or b"").decode("utf-8", "replace")[-1800:]
        raise RuntimeError(f"{Path(args[0]).name} failed ({result.returncode}): {detail}")
    return result.stdout if binary else result.stdout.decode("utf-8", "replace").strip()


class DarlingRuntime:
    def __init__(self, api_url: str, display: str = ":88"):
        self.api_url = validate_api_url(api_url)
        self.display = display
        self.darling = shutil.which(os.environ.get("DARLING_BIN", "darling"))
        self.xvfb = shutil.which("Xvfb")
        self.xdotool = shutil.which("xdotool")
        self.xwd = shutil.which("xwd")
        self.convert = shutil.which("convert") or shutil.which("magick")
        self.xauth = shutil.which("xauth")
        self.lock = threading.RLock()
        self.shutdown_event = threading.Event()
        self.session: dict[str, Any] | None = None

    def health(self) -> dict[str, Any]:
        missing = [
            name for name, value in (
                ("darling", self.darling), ("Xvfb", self.xvfb),
                ("xdotool", self.xdotool), ("xwd", self.xwd),
                ("ImageMagick convert/magick", self.convert),
                ("xauth", self.xauth),
            ) if not value
        ]
        status = "not-ready"
        if not missing:
            try:
                os_release = checked_run([self.darling, "shell", "uname", "-s"], timeout=15)
                if "Darwin" not in os_release:
                    missing.append("Darling did not report a Darwin environment")
                else:
                    status = "ready"
            except (OSError, RuntimeError, subprocess.TimeoutExpired) as exc:
                missing.append(str(exc))
        return {
            "available": not missing,
            "runtime": "darling-xvfb",
            "status": status if not missing else "not-ready",
            "session_active": self.session is not None,
            "display": self.display,
            "missing": missing,
            "network": "host-network-visible",
            "warning": "Darling is experimental and is not a security sandbox. Run only trusted DMG files.",
        }

    def _env(self, xauthority: Path | None = None) -> dict[str, str]:
        env = os.environ.copy()
        env["DISPLAY"] = self.display
        authority = xauthority
        if authority is None and self.session is not None:
            authority = self.session.get("xauthority")
        if authority is not None:
            env["XAUTHORITY"] = str(authority)
        return env

    def _download_dmg(self, file_id: str, token: str, destination: Path) -> None:
        request = urllib.request.Request(
            f"{self.api_url}/api/files/{file_id}/dmg",
            headers={"Authorization": f"Bearer {token}", "Cache-Control": "no-store"},
            method="GET",
        )
        total = 0
        try:
            with urllib.request.urlopen(request, timeout=30) as response, destination.open("xb") as output:
                declared = response.headers.get("Content-Length")
                if declared and (not declared.isdigit() or int(declared) > MAX_DMG_BYTES):
                    raise RuntimeError("The staged DMG exceeds the 512 MB host-agent limit.")
                while True:
                    chunk = response.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_DMG_BYTES:
                        raise RuntimeError("The staged DMG exceeds the 512 MB host-agent limit.")
                    output.write(chunk)
        except urllib.error.HTTPError as exc:
            raise RuntimeError("The staged DMG could not be retrieved. Upload it again if its token expired.") from exc
        if total == 0:
            raise RuntimeError("The API returned an empty DMG.")

    def create_session(self, file_id: str, token: str) -> dict[str, Any]:
        if not FILE_ID.fullmatch(file_id) or not 32 <= len(token) <= 128:
            raise ValueError("Invalid DMG capability.")
        if not all((self.darling, self.xvfb, self.xdotool, self.xwd, self.convert, self.xauth)):
            raise RuntimeError("Darling, Xvfb, xauth, xdotool, xwd and ImageMagick must be installed before creating a DMG session.")
        with self.lock:
            if self.session is not None:
                raise RuntimeError("Only one Darling DMG session is allowed at a time.")
            directory = Path(tempfile.mkdtemp(prefix="runeverything-dmg-"))
            image = directory / "application.dmg"
            log_path = directory / "xvfb.log"
            log = log_path.open("wb")
            xvfb = None
            mount = None
            xauthority = directory / "Xauthority"
            session_env = self._env(xauthority)
            try:
                self._download_dmg(file_id, token, image)
                cookie = secrets.token_hex(16)
                checked_run(
                    [self.xauth, "-f", str(xauthority), "add", self.display, "MIT-MAGIC-COOKIE-1", cookie],
                    timeout=10,
                )
                os.chmod(xauthority, 0o600)
                xvfb = subprocess.Popen(
                    [self.xvfb, self.display, "-screen", "0", "1280x800x24", "-nolisten", "tcp", "-auth", str(xauthority)],
                    stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                    env=session_env,
                )
                time.sleep(1)
                if xvfb.poll() is not None:
                    raise RuntimeError(f"Xvfb could not start. Inspect {log_path}.")
                guest_image = "/Volumes/SystemRoot" + str(image)
                attach = checked_run(
                    [self.darling, "shell", "hdiutil", "attach", "-readonly", "-nobrowse", "-plist", guest_image],
                    timeout=120, binary=True, env=session_env,
                )
                plist = plistlib.loads(attach)
                entities = plist.get("system-entities", []) if isinstance(plist, dict) else []
                for entity in entities:
                    candidate = entity.get("mount-point") if isinstance(entity, dict) else None
                    if isinstance(candidate, str) and candidate.startswith("/Volumes/"):
                        mount = candidate
                        break
                if not mount:
                    raise RuntimeError("Darling mounted the DMG but returned no volume mount point.")
                listing = checked_run(
                    [self.darling, "shell", "find", mount, "-maxdepth", "5", "-type", "d", "-name", "*.app", "-print"],
                    timeout=60, env=session_env,
                )
                apps = []
                for line in listing.splitlines():
                    value = line.strip()
                    if value.startswith(mount.rstrip("/") + "/") and value.endswith(".app") and "\n" not in value:
                        apps.append({"id": value, "name": Path(value).name[:-4]})
                apps = apps[:100]
                session = {
                    "id": uuid.uuid4().hex,
                    "token": __import__("secrets").token_urlsafe(32),
                    "directory": directory,
                    "image": image,
                    "mount": mount,
                    "xauthority": xauthority,
                    "apps": apps,
                    "xvfb": xvfb,
                    "log": log,
                    "log_path": log_path,
                    "launched": None,
                    "created": time.time(),
                    "last_activity": time.time(),
                }
                self.session = session
                return {
                    "id": session["id"],
                    "session_token": session["token"],
                    "applications": apps,
                    "runtime": "Darling",
                    "mount": "read-only",
                    "network": "host-network-visible",
                    "warning": "La aplicación se ejecuta en el host mediante Darling; no es una VM ni un sandbox.",
                }
            except Exception:
                if mount:
                    subprocess.run(
                        [self.darling, "shell", "hdiutil", "detach", mount],
                        capture_output=True, timeout=20, check=False, env=session_env,
                    )
                if xvfb is not None:
                    xvfb.terminate()
                    try:
                        xvfb.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        xvfb.kill()
                log.close()
                shutil.rmtree(directory, ignore_errors=True)
                raise

    def _require(self, session_id: str, authorization: str) -> dict[str, Any]:
        session = self.session
        supplied = authorization.removeprefix("Bearer ").strip()
        if (
            session is None or session_id != session["id"] or not supplied
            or not hmac.compare_digest(supplied, session["token"])
        ):
            raise PermissionError("Darling session is invalid or expired.")
        return session

    def applications(self, session_id: str, authorization: str) -> dict[str, Any]:
        with self.lock:
            session = self._require(session_id, authorization)
            return {"applications": session["apps"]}

    def launch(self, session_id: str, authorization: str, application_id: str, approved: bool) -> dict[str, Any]:
        with self.lock:
            session = self._require(session_id, authorization)
            session["last_activity"] = time.time()
            if not approved:
                raise PermissionError("Explicit confirmation is required before launching a DMG application.")
            app = next((value for value in session["apps"] if value["id"] == application_id), None)
            if app is None:
                raise ValueError("The selected application is not part of this mounted DMG.")
            # This launches user-supplied code with the current user's privileges.
            # The browser must ask for confirmation; Darling is not a sandbox.
            process = subprocess.Popen(
                [self.darling, "open", app["id"]],
                stdin=subprocess.DEVNULL, stdout=session["log"], stderr=subprocess.STDOUT,
                env=self._env(),
            )
            session["launched"] = app["id"]
            session["app_process"] = process
            time.sleep(1)
            return {"started": process.poll() is None, "application_id": application_id}

    def screen(self, session_id: str, authorization: str) -> bytes:
        with self.lock:
            self._require(session_id, authorization)
            env = self._env()
            raw = checked_run([self.xwd, "-display", self.display, "-root", "-silent"], timeout=15, binary=True, env=env)
            command = [self.convert, "xwd:-", "png:-"]
            result = subprocess.run(command, input=raw, capture_output=True, timeout=20, check=False, env=env)
            if result.returncode or not result.stdout.startswith(b"\x89PNG\r\n\x1a\n") or len(result.stdout) > MAX_SCREENSHOT_BYTES:
                detail = (result.stderr or b"").decode("utf-8", "replace")[-1000:]
                raise RuntimeError("Could not capture Darling desktop as PNG. " + detail)
            return result.stdout

    def input(self, session_id: str, authorization: str, kind: str, payload: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            session = self._require(session_id, authorization)
            session["last_activity"] = time.time()
            env = self._env()
            if kind == "move":
                x, y = payload.get("x"), payload.get("y")
                if type(x) is not int or type(y) is not int or not (0 <= x <= 1279 and 0 <= y <= 799):
                    raise ValueError("Pointer coordinates are outside the Darling desktop.")
                checked_run([self.xdotool, "mousemove", str(x), str(y)], timeout=5, env=env)
                return {"accepted": True}
            if kind == "button":
                x, y = payload.get("x"), payload.get("y")
                action = payload.get("action")
                button = payload.get("button", "left")
                buttons = {"left": "1", "middle": "2", "right": "3"}
                if type(x) is not int or type(y) is not int or not (0 <= x <= 1279 and 0 <= y <= 799):
                    raise ValueError("Pointer coordinates are outside the Darling desktop.")
                if action not in {"down", "up"} or button not in buttons:
                    raise ValueError("Unsupported mouse operation.")
                checked_run([self.xdotool, "mousemove", str(x), str(y), "mousedown" if action == "down" else "mouseup", buttons[button]], timeout=5, env=env)
                return {"accepted": True}
            if kind == "text":
                value = payload.get("text")
                if not isinstance(value, str) or len(value) > 512 or any(ord(ch) < 32 for ch in value):
                    raise ValueError("Text input is invalid or too long.")
                checked_run([self.xdotool, "type", "--clearmodifiers", "--delay", "1", "--", value], timeout=15, env=env)
                return {"accepted": True}
            if kind == "key":
                value = payload.get("key")
                allowed = {
                    "Return", "Enter", "Escape", "Tab", "space", "BackSpace", "Delete",
                    "Left", "Right", "Up", "Down", "Home", "End", "Page_Up", "Page_Down",
                    "F5", "F11", "ctrl+a", "ctrl+c", "ctrl+v", "ctrl+x", "ctrl+l", "ctrl+w", "ctrl+q",
                    "alt+F4",
                }
                if value not in allowed:
                    raise ValueError("This key is not supported by the Darling input bridge.")
                checked_run([self.xdotool, "key", value], timeout=5, env=env)
                return {"accepted": True}
        raise ValueError("Unsupported Darling input operation.")

    def reap_expired_sessions(self, idle_timeout: int, max_age: int, interval: int = 15) -> None:
        """Detach abandoned DMGs and stop the dedicated display."""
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
                print(f"Darling session {credentials[0]} expired; detaching DMG.")
                try:
                    self.stop(credentials[0], f"Bearer {credentials[1]}")
                except Exception as exc:
                    print(f"Darling session cleanup failed: {exc}")

    def stop(self, session_id: str, authorization: str) -> dict[str, Any]:
        with self.lock:
            session = self._require(session_id, authorization)
            app_process = session.get("app_process")
            if app_process is not None and app_process.poll() is None:
                app_process.terminate()
                try:
                    app_process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    app_process.kill()
                    try:
                        app_process.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        pass
            try:
                checked_run(
                    [self.darling, "shell", "hdiutil", "detach", session["mount"]],
                    timeout=30, env=self._env(),
                )
            finally:
                xvfb = session["xvfb"]
                xvfb.terminate()
                try:
                    xvfb.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    xvfb.kill()
                session["log"].close()
                shutil.rmtree(session["directory"], ignore_errors=True)
                self.session = None
            return {"stopped": True, "detached": True, "cleaned": True}


class Handler(BaseHTTPRequestHandler):
    server_version = "RunEverythingDarlingAgent/1.0"

    def log_message(self, *_args):
        return

    @property
    def runtime(self) -> DarlingRuntime:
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
        data = json.loads(self.rfile.read(int(length)))
        if not isinstance(data, dict):
            raise ValueError("A JSON object is required.")
        return data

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
            authorization = self.headers.get("Authorization", "")
            if action == "applications":
                self._json(200, self.runtime.applications(session_id, authorization))
            else:
                self._send(200, self.runtime.screen(session_id, authorization), "image/png")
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
                self._json(201, self.runtime.create_session(
                    str(payload.get("file_id", "")), str(payload.get("upload_token", "")),
                ))
                return
            match = re.fullmatch(r"/sessions/([a-f0-9]{32})/(launch|input/(button|move|text|key))", path)
            if not match:
                self._json(404, {"detail": "Route not found."})
                return
            session_id, action, input_kind = match.groups()
            authorization = self.headers.get("Authorization", "")
            if action == "launch":
                result = self.runtime.launch(
                    session_id, authorization, str(payload.get("application_id", "")),
                    payload.get("approved") is True,
                )
            else:
                result = self.runtime.input(session_id, authorization, input_kind, payload)
            self._json(200, result)
        except PermissionError as exc:
            self._json(403, {"detail": str(exc)})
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
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8012)
    parser.add_argument("--api-url", default=os.environ.get("RUNEVERYTHING_API_URL", "http://127.0.0.1:8000"))
    parser.add_argument("--origin", default=os.environ.get("RUNEVERYTHING_ALLOWED_ORIGIN", DEFAULT_ORIGIN))
    parser.add_argument("--display", default=":88")
    parser.add_argument("--idle-timeout", type=int, default=900, help="Stop a session after this many seconds without user input.")
    parser.add_argument("--max-session-age", type=int, default=3600, help="Hard session lifetime in seconds.")
    args = parser.parse_args()
    if args.host not in {"127.0.0.1", "::1", "localhost"}:
        parser.error("The Darling host agent must bind to loopback only.")
    if not 1024 <= args.port <= 65535 or not re.fullmatch(r":[0-9]{1,3}", args.display):
        parser.error("Port or X display is outside the allowed range.")
    if not 60 <= args.idle_timeout <= 86400 or not 300 <= args.max_session_age <= 86400:
        parser.error("Session idle timeout and maximum age are outside the allowed range.")
    if not args.origin.startswith("https://") or urlsplit(args.origin).path not in {"", "/"}:
        parser.error("--origin must be an exact HTTPS origin without a path.")
    runtime = DarlingRuntime(args.api_url, args.display)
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
    print(f"RunEverything Darling host agent: http://{args.host}:{args.port}")
    print(f"Allowed browser origin: {server.allowed_origin}")
    print("DMG mount is read-only. Darling is not a sandbox; only run trusted images.")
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
