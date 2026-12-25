#!/usr/bin/env python3
"""Run one local Android Emulator smoke test; not a browser session service."""
from __future__ import annotations

import argparse
import os
import platform
import re
import subprocess
import sys
import time
from pathlib import Path


def sdk_root() -> Path:
    configured = os.environ.get("ANDROID_SDK_ROOT") or os.environ.get("ANDROID_HOME")
    if configured:
        return Path(configured).expanduser().resolve()
    if platform.system() == "Windows":
        local = os.environ.get("LOCALAPPDATA")
        if not local:
            raise RuntimeError("Set ANDROID_SDK_ROOT.")
        return Path(local) / "Android" / "Sdk"
    return Path.home() / "Android" / "Sdk"


def locate(root: Path, relative: str) -> Path:
    path = root / relative
    if platform.system() == "Windows" and not path.suffix:
        path = path.with_suffix(".exe")
    if not path.is_file():
        raise RuntimeError(f"Missing Android SDK tool: {path}")
    return path


def command(args: list[str], *, timeout: int = 30, capture: bool = True) -> str:
    result = subprocess.run(args, capture_output=capture, text=True, timeout=timeout, check=False)
    if result.returncode:
        detail = (result.stderr or result.stdout or "").strip()[-2000:]
        raise RuntimeError(f"Command failed ({result.returncode}): {args[0]}: {detail}")
    return result.stdout.strip() if capture else ""


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    parser.add_argument("package_name")
    parser.add_argument("--avd-name", default="RunEverything_API_37")
    parser.add_argument("--boot-timeout", type=int, default=240)
    parser.add_argument("--screenshot", type=Path, default=Path("android-smoke.png"))
    args = parser.parse_args()

    apk = args.apk.expanduser().resolve(strict=True)
    if apk.suffix.lower() != ".apk":
        raise RuntimeError("Input must be an .apk file.")
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*", args.package_name):
        raise RuntimeError("Package name is invalid.")
    if args.boot_timeout < 30 or args.boot_timeout > 900:
        raise RuntimeError("--boot-timeout must be between 30 and 900 seconds.")

    sdk = sdk_root()
    emulator = locate(sdk, str(Path("emulator") / "emulator"))
    adb = locate(sdk, str(Path("platform-tools") / "adb"))
    avds = command([str(emulator), "-list-avds"]).splitlines()
    if args.avd_name not in {value.strip() for value in avds}:
        raise RuntimeError(f"AVD is not installed: {args.avd_name}")

    devices = command([str(adb), "devices"]).splitlines()[1:]
    active_emulators = [line for line in devices if line.startswith("emulator-") and "\tdevice" in line]
    if active_emulators:
        raise RuntimeError("Another Android Emulator is already running. Only one AVD is permitted.")

    serial = "emulator-5554"
    log_path = Path.cwd() / "android-emulator-smoke.log"
    log = log_path.open("w", encoding="utf-8")
    process = subprocess.Popen(
        [
            str(emulator), "-avd", args.avd_name, "-port", "5554",
            "-no-window", "-no-audio", "-no-boot-anim", "-no-snapshot", "-wipe-data",
            "-gpu", "swiftshader_indirect", "-memory", "1536", "-cores", "2",
            "-camera-back", "none", "-camera-front", "none",
        ],
        stdout=log,
        stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL,
    )

    def adb_call(*parts: str, timeout: int = 30) -> str:
        return command([str(adb), "-s", serial, *parts], timeout=timeout)

    try:
        command([str(adb), "start-server"])
        deadline = time.monotonic() + args.boot_timeout
        booted = False
        while time.monotonic() < deadline:
            if process.poll() is not None:
                raise RuntimeError(f"Android Emulator exited early; inspect {log_path}.")
            try:
                state = command([str(adb), "-s", serial, "get-state"], timeout=5)
                if state == "device" and adb_call("shell", "getprop", "sys.boot_completed", timeout=5) == "1":
                    booted = True
                    break
            except (RuntimeError, subprocess.TimeoutExpired):
                pass
            time.sleep(3)
        if not booted:
            raise RuntimeError(f"Android Emulator did not boot within {args.boot_timeout}s; inspect {log_path}.")

        # Reduce accidental connectivity during local smoke tests. This is not
        # the final per-session egress firewall or network broker.
        adb_call("shell", "svc", "wifi", "disable")
        adb_call("shell", "svc", "data", "disable")
        adb_call("shell", "settings", "put", "global", "airplane_mode_on", "1")
        adb_call("shell", "am", "broadcast", "-a", "android.intent.action.AIRPLANE_MODE", "--ez", "state", "true")

        command([str(adb), "-s", serial, "install", "-r", "-t", str(apk)], timeout=180)
        resolved = adb_call(
            "shell", "cmd", "package", "resolve-activity", "--brief",
            "-c", "android.intent.category.LAUNCHER", args.package_name,
        )
        components = [line.strip() for line in resolved.splitlines() if "/" in line]
        if not components or not re.fullmatch(r"[A-Za-z0-9_.]+/[A-Za-z0-9_.$]+", components[-1]):
            raise RuntimeError("Android Package Manager could not resolve a launcher activity.")
        adb_call("shell", "am", "start", "-n", components[-1])
        remote = "/sdcard/RunEverything-smoke.png"
        adb_call("shell", "screencap", "-p", remote)
        args.screenshot.parent.mkdir(parents=True, exist_ok=True)
        command([str(adb), "-s", serial, "pull", remote, str(args.screenshot.resolve())], timeout=60)
        print(f"APK installed and launched: {args.package_name}")
        print(f"Screenshot: {args.screenshot.resolve()}")
        print("Local smoke test only; the web session gateway, video/input bridge and strict egress broker are not yet connected.")
        return 0
    finally:
        try:
            subprocess.run([str(adb), "-s", serial, "emu", "kill"], capture_output=True, timeout=10, check=False)
        except (OSError, subprocess.TimeoutExpired):
            pass
        try:
            process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
        log.close()


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, subprocess.TimeoutExpired) as exc:
        print(f"Android smoke run failed: {exc}", file=sys.stderr)
        raise SystemExit(1)
