#!/usr/bin/env python3
"""Install the official Android command-line tools and one local AVD on demand."""
from __future__ import annotations

import argparse
import hashlib
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path, PurePosixPath

TOOLS_REVISION = "15859902"
DOWNLOADS = {
    "Windows": (
        f"https://dl.google.com/android/repository/commandlinetools-win-{TOOLS_REVISION}_latest.zip",
        "90ae805d20434428bffcb699c290860f19bb5f66a67e6b330067e3de801fb04a",
    ),
    "Linux": (
        f"https://dl.google.com/android/repository/commandlinetools-linux-{TOOLS_REVISION}_latest.zip",
        "4e4c464f145a7512b57d088ac6c278c03c9eea610886b35a5e0804e74eedf583",
    ),
}
DEFAULT_API_LEVEL = 37


def sdk_root() -> Path:
    configured = os.environ.get("ANDROID_SDK_ROOT") or os.environ.get("ANDROID_HOME")
    if configured:
        return Path(configured).expanduser().resolve()
    if platform.system() == "Windows":
        local = os.environ.get("LOCALAPPDATA")
        if not local:
            raise RuntimeError("LOCALAPPDATA is not available; set ANDROID_SDK_ROOT.")
        return Path(local) / "Android" / "Sdk"
    return Path.home() / "Android" / "Sdk"


def download_verified(url: str, expected_sha256: str, destination: Path) -> None:
    digest = hashlib.sha256()
    with urllib.request.urlopen(url, timeout=60) as response, destination.open("wb") as output:
        while True:
            chunk = response.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
            output.write(chunk)
    actual = digest.hexdigest()
    if actual.lower() != expected_sha256.lower():
        destination.unlink(missing_ok=True)
        raise RuntimeError(f"Android command-line tools checksum mismatch: {actual}")


def safe_extract(zip_path: Path, destination: Path) -> None:
    root = destination.resolve()
    with zipfile.ZipFile(zip_path) as archive:
        for info in archive.infolist():
            name = info.filename.replace("\\", "/")
            pure = PurePosixPath(name)
            if pure.is_absolute() or any(part in {"", ".", ".."} or ":" in part for part in pure.parts):
                raise RuntimeError(f"Unsafe path in Android tools archive: {name!r}")
            target = (root / Path(*pure.parts)).resolve()
            if not target.is_relative_to(root):
                raise RuntimeError(f"Android tools archive escapes destination: {name!r}")
            unix_mode = (info.external_attr >> 16) & 0xFFFF
            if unix_mode and (unix_mode & 0o170000) == 0o120000:
                raise RuntimeError(f"Symlink in Android tools archive is not accepted: {name!r}")
        archive.extractall(destination)


def executable(root: Path, relative: str) -> Path:
    path = root / relative
    if platform.system() == "Windows" and not path.suffix:
        batch = path.with_suffix(".bat")
        executable_path = path.with_suffix(".exe")
        path = batch if batch.is_file() else executable_path
    if not path.is_file():
        raise RuntimeError(f"Required Android SDK tool is missing: {path}")
    return path


def run(command: list[str], *, input_text: str | None = None) -> None:
    display = subprocess.list2cmdline(command) if platform.system() == "Windows" else " ".join(command)
    print("+", display)
    actual = command
    if platform.system() == "Windows" and Path(command[0]).suffix.lower() == ".bat":
        actual = [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/c", subprocess.list2cmdline(command)]
    result = subprocess.run(actual, input=input_text, text=True, check=False)
    if result.returncode != 0:
        raise RuntimeError(f"Command failed with exit code {result.returncode}: {command[0]}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--api-level", type=int, default=DEFAULT_API_LEVEL)
    parser.add_argument("--avd-name", default=f"RunEverything_API_{DEFAULT_API_LEVEL}")
    parser.add_argument("--sdk-root", type=Path, default=sdk_root())
    args = parser.parse_args()

    if args.api_level < 33 or args.api_level > 38:
        parser.error("--api-level must be between 33 and 38")
    if not args.avd_name or len(args.avd_name) > 40 or not all(c.isalnum() or c in "_.-" for c in args.avd_name):
        parser.error("--avd-name contains unsupported characters")

    system = platform.system()
    if system not in DOWNLOADS:
        raise RuntimeError("This installer currently supports Windows 11 and Fedora/Linux hosts.")

    sdk = args.sdk_root.expanduser().resolve()
    sdk.mkdir(parents=True, exist_ok=True)
    os.environ["ANDROID_SDK_ROOT"] = str(sdk)
    os.environ["ANDROID_HOME"] = str(sdk)

    cmdline_tools = sdk / "cmdline-tools" / "latest"
    sdkmanager_rel = Path("cmdline-tools") / "latest" / "bin" / "sdkmanager"
    avdmanager_rel = Path("cmdline-tools") / "latest" / "bin" / "avdmanager"
    sdkmanager = sdk / str(sdkmanager_rel)
    if platform.system() == "Windows":
        sdkmanager = sdkmanager.with_suffix(".bat")
    if not sdkmanager.is_file():
        url, expected_hash = DOWNLOADS[system]
        with tempfile.TemporaryDirectory(prefix="runeverything-android-tools-") as temp:
            temp_dir = Path(temp)
            archive = temp_dir / "commandlinetools.zip"
            print(f"Downloading official Android command-line tools for {system}...")
            download_verified(url, expected_hash, archive)
            extraction = temp_dir / "extract"
            extraction.mkdir()
            safe_extract(archive, extraction)
            source = extraction / "cmdline-tools"
            if not (source / "bin" / ("sdkmanager.bat" if system == "Windows" else "sdkmanager")).is_file():
                raise RuntimeError("Unexpected Android command-line tools archive layout.")
            if cmdline_tools.exists():
                raise RuntimeError(
                    f"{cmdline_tools} already exists but has no sdkmanager. Move it aside before retrying."
                )
            cmdline_tools.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(source), str(cmdline_tools))

    sdkmanager = executable(sdk, str(sdkmanager_rel))
    avdmanager = executable(sdk, str(avdmanager_rel))
    platform_tools = executable(sdk, str(Path("platform-tools") / "adb"))
    emulator = executable(sdk, str(Path("emulator") / "emulator"))

    print()
    print("Review and accept Google's Android SDK licenses in the interactive prompt.")
    run([str(sdkmanager), f"--sdk_root={sdk}", "--licenses"])

    image_api = f"{args.api_level}.0" if args.api_level == 37 else str(args.api_level)
    image = f"system-images;android-{image_api};google_apis_playstore;x86_64"
    platform_package = f"platforms;android-{args.api_level}"
    run([
        str(sdkmanager), f"--sdk_root={sdk}", "--install",
        "platform-tools", "emulator", platform_package, image,
    ])

    listing = subprocess.run(
        [str(emulator), "-list-avds"],
        capture_output=True,
        text=True,
        check=False,
    )
    if listing.returncode != 0:
        raise RuntimeError("Could not enumerate Android virtual devices.")
    avds = {line.strip() for line in listing.stdout.splitlines() if line.strip()}
    if args.avd_name not in avds:
        run([
            str(avdmanager), "create", "avd",
            "-n", args.avd_name,
            "-k", image,
            "-d", "pixel_2",
            "-f",
        ], input_text="no\n")

    avd_home = Path(os.environ.get("ANDROID_AVD_HOME", Path.home() / ".android" / "avd"))
    config = avd_home / f"{args.avd_name}.avd" / "config.ini"
    if config.is_file():
        settings = {
            "hw.ramSize": "1536",
            "hw.cpu.ncore": "2",
            "hw.gpu.enabled": "yes",
            "hw.gpu.mode": "swiftshader_indirect",
            "hw.lcd.width": "720",
            "hw.lcd.height": "1280",
            "hw.lcd.density": "320",
            "disk.dataPartition.size": "4G",
        }
        lines = [line for line in config.read_text(encoding="utf-8").splitlines() if not any(
            line.startswith(key + "=") for key in settings
        )]
        lines.extend(f"{key}={value}" for key, value in settings.items())
        config.write_text("\n".join(lines) + "\n", encoding="utf-8")

    print()
    if system == "Windows":
        acceleration = subprocess.run([str(emulator), "-accel-check"], text=True, capture_output=True)
        print((acceleration.stdout + acceleration.stderr).strip())
        if acceleration.returncode != 0:
            print("WARNING: WHPX acceleration was not confirmed. Enable Windows Hypervisor Platform and AMD SVM.", file=sys.stderr)
    elif not (Path("/dev/kvm").exists() and os.access("/dev/kvm", os.R_OK | os.W_OK)):
        print("WARNING: /dev/kvm is unavailable to this user; emulator performance may be poor.", file=sys.stderr)
        print("On Fedora, install KVM/QEMU packages and grant your account access to /dev/kvm.", file=sys.stderr)

    print()
    print("Android system image installed locally.")
    print(f"SDK root: {sdk}")
    print(f"AVD: {args.avd_name}")
    print(f"System image: {image}")
    print("No APK was executed. Large system files remain local and are not committed to Git.")
    print("The browser-connected Android host agent is implemented; this command only prepares the local SDK and AVD.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, zipfile.BadZipFile) as exc:
        print(f"Android runtime setup failed: {exc}", file=sys.stderr)
        raise SystemExit(1)
