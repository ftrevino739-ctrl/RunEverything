#!/usr/bin/env python3
"""Install the pinned SiLike browser runtime locally without committing its payload."""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import uuid
import zipfile
from pathlib import Path, PurePosixPath

UPSTREAM_COMMIT = "cb39450ef8e32d47a0a73c9d043441d045dca8a7"
ARCHIVE_URL = f"https://codeload.github.com/rippleicethorn/SiLike-Android/zip/{UPSTREAM_COMMIT}"
ARCHIVE_PREFIX = f"SiLike-Android-{UPSTREAM_COMMIT}/app/src/main/assets/silike/"
MAX_ARCHIVE_BYTES = 200 * 1024 * 1024
MAX_EXPANDED_BYTES = 200 * 1024 * 1024
MAX_FILES = 256
MAX_BRIDGE_JS_BYTES = 5 * 1024 * 1024
MAX_BRIDGE_WASM_BYTES = 50 * 1024 * 1024
BRIDGE_RELEASES_URL = "https://api.github.com/repos/ftrevino739-ctrl/RunEverything/releases?per_page=30"
BRIDGE_ASSETS = ("metal2vulkan_bridge.js", "metal2vulkan_bridge_bg.wasm")
EXPECTED_ROOT_PARTS = 40
REQUIRED_FILES = ("index.html", "silike.js", "silike.css", "gpu.js", "prepared.json", "NOTICE.txt")
RUNTIME_FILES = (
    "bundle_fetch.js", "image_fetch.js", "silike-runtime.js", "silike-runtime.wasm",
    "silike-shaders.js", "silike-shaders.wasm", "neo_wgsl.wasm",
)


def safe_relative_path(value: str) -> str:
    if not value or "\x00" in value or "\\" in value or value.startswith("/"):
        raise ValueError("Archive contains an unsafe path.")
    if any(part in {"", ".", ".."} for part in value.split("/")):
        raise ValueError("Archive contains an unsafe path.")
    path = PurePosixPath(value)
    if path.is_absolute() or any(":" in part for part in path.parts):
        raise ValueError("Archive contains an unsafe path.")
    return str(path)


def extract_pinned_assets(archive_path: Path, destination: Path) -> int:
    seen: set[str] = set()
    expanded = 0
    count = 0
    with zipfile.ZipFile(archive_path) as archive:
        for entry in archive.infolist():
            if not entry.filename.startswith(ARCHIVE_PREFIX):
                continue
            relative = entry.filename[len(ARCHIVE_PREFIX):]
            if not relative or entry.is_dir():
                continue
            relative = safe_relative_path(relative)
            normalized = relative.casefold()
            if normalized in seen:
                raise ValueError(f"Duplicate archive path: {relative}")
            seen.add(normalized)
            mode = (entry.external_attr >> 16) & 0xFFFF
            if mode and (mode & 0o170000) == 0o120000:
                raise ValueError(f"Archive contains a symbolic link: {relative}")
            if entry.flag_bits & 0x1:
                raise ValueError(f"Archive contains an encrypted file: {relative}")
            if entry.file_size < 0 or entry.compress_size < 0:
                raise ValueError(f"Archive contains invalid sizes: {relative}")
            if entry.compress_size == 0 and entry.file_size:
                raise ValueError(f"Archive contains an invalid compressed file: {relative}")
            if entry.compress_size and entry.file_size / entry.compress_size > 200:
                raise ValueError(f"Archive compression ratio is too high: {relative}")
            expanded += entry.file_size
            count += 1
            if expanded > MAX_EXPANDED_BYTES or count > MAX_FILES:
                raise ValueError("SiLike archive exceeds the extraction limits.")

            target = destination.joinpath(*PurePosixPath(relative).parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            written = 0
            with archive.open(entry) as source, target.open("xb") as output:
                while chunk := source.read(1024 * 1024):
                    written += len(chunk)
                    if written > entry.file_size:
                        raise ValueError(f"Archive entry expanded beyond its declared size: {relative}")
                    output.write(chunk)
            if written != entry.file_size:
                raise ValueError(f"Archive entry size mismatch: {relative}")
    if count < 50:
        raise ValueError("Archive does not contain the expected SiLike asset tree.")
    return count



def download_browser_bridge(destination: Path) -> str:
    headers = {"User-Agent": "RunEverything-SiLike-installer/1.0", "Accept": "application/vnd.github+json"}
    token = os.environ.get("GITHUB_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(BRIDGE_RELEASES_URL, headers=headers)
    with urllib.request.urlopen(request, timeout=30) as response:
        releases = json.loads(response.read().decode("utf-8"))
    release = next(
        (
            item for item in releases
            if isinstance(item, dict)
            and isinstance(item.get("tag_name"), str)
            and item["tag_name"].startswith("metal-air-bridge-")
            and not item.get("draft", False)
        ),
        None,
    )
    if release is None:
        raise ValueError("No validated Metal AIR browser bridge release exists yet; wait for the IPA compiler workflow to publish one.")
    assets = release.get("assets")
    if not isinstance(assets, list):
        raise ValueError("The latest Metal AIR bridge release has no asset list.")
    by_name = {item.get("name"): item for item in assets if isinstance(item, dict)}
    for name in BRIDGE_ASSETS:
        asset = by_name.get(name)
        if not asset:
            raise ValueError(f"The Metal AIR bridge release is missing {name}.")
        url = asset.get("browser_download_url")
        expected = asset.get("size")
        limit = MAX_BRIDGE_WASM_BYTES if name.endswith(".wasm") else MAX_BRIDGE_JS_BYTES
        if (
            not isinstance(url, str)
            or not url.startswith("https://github.com/ftrevino739-ctrl/RunEverything/releases/download/")
            or type(expected) is not int
            or expected <= 0
            or expected > limit
        ):
            raise ValueError(f"The Metal AIR bridge release contains invalid metadata for {name}.")
        download = urllib.request.Request(url, headers={"User-Agent": "RunEverything-SiLike-installer/1.0"})
        target = destination / name
        total = 0
        with urllib.request.urlopen(download, timeout=180) as response, target.open("xb") as output:
            while chunk := response.read(1024 * 1024):
                total += len(chunk)
                if total > limit:
                    raise ValueError(f"The Metal AIR bridge asset exceeds its size limit: {name}")
                output.write(chunk)
        if total != expected:
            raise ValueError(f"The Metal AIR bridge asset size does not match its release metadata: {name}")
    bridge_js = (destination / "metal2vulkan_bridge.js").read_text(encoding="utf-8")
    for export in ("inspect_metallib", "compile_metallib_function"):
        if export not in bridge_js:
            raise ValueError(f"The downloaded Metal AIR bridge does not export {export}.")
    if (destination / "metal2vulkan_bridge_bg.wasm").read_bytes()[:4] != b"\x00asm":
        raise ValueError("The downloaded Metal AIR bridge has an invalid WebAssembly header.")
    return release["tag_name"]

def validate_assets(root: Path) -> dict[str, int]:
    for name in REQUIRED_FILES:
        if not (root / name).is_file():
            raise ValueError(f"Missing required SiLike asset: {name}")

    prepared_path = root / "prepared.json"
    if prepared_path.stat().st_size > 1024 * 1024:
        raise ValueError("prepared.json exceeds the manifest size limit.")
    prepared = json.loads(prepared_path.read_text(encoding="utf-8"))
    runtime = prepared.get("runtime") if isinstance(prepared, dict) else None
    runtime_id = runtime.get("id") if isinstance(runtime, dict) else None
    if not isinstance(runtime_id, str) or len(runtime_id) != 64 or any(c not in "0123456789abcdef" for c in runtime_id):
        raise ValueError("prepared.json contains an invalid runtime ID.")
    if runtime.get("base") != f"./runtime/{runtime_id}/":
        raise ValueError("prepared.json contains an invalid runtime base.")
    runtime_dir = root / "runtime" / runtime_id
    bridge_js = root / "metal2vulkan_bridge.js"
    bridge_wasm = root / "metal2vulkan_bridge_bg.wasm"
    if not bridge_js.is_file() or not bridge_wasm.is_file():
        raise ValueError("Missing the published Metal AIR browser bridge assets.")
    if bridge_wasm.stat().st_size <= 0 or bridge_wasm.read_bytes()[:4] != b"\x00asm":
        raise ValueError("Invalid Metal AIR browser bridge WebAssembly asset.")
    bridge_source = bridge_js.read_text(encoding="utf-8")
    if "inspect_metallib" not in bridge_source or "compile_metallib_function" not in bridge_source:
        raise ValueError("Metal AIR browser bridge is missing required compiler exports.")
    for name in RUNTIME_FILES:
        path = runtime_dir / name
        if not path.is_file() or path.stat().st_size <= 0:
            raise ValueError(f"Missing or empty runtime asset: runtime/{runtime_id}/{name}")
        if name.endswith(".wasm") and path.read_bytes()[:4] != b"\x00asm":
            raise ValueError(f"Invalid WebAssembly header: runtime/{runtime_id}/{name}")

    system = prepared.get("root")
    root_id = system.get("id") if isinstance(system, dict) else None
    root_url = system.get("url") if isinstance(system, dict) else None
    root_bytes = system.get("bytes") if isinstance(system, dict) else None
    manifest_prefix = "./root-image/"
    manifest_suffix = ".parts.json"
    manifest_id = (
        root_url[len(manifest_prefix):-len(manifest_suffix)]
        if isinstance(root_url, str)
        and root_url.startswith(manifest_prefix)
        and root_url.endswith(manifest_suffix)
        else ""
    )
    valid_digest = lambda value: (
        isinstance(value, str) and len(value) == 64
        and all(character in "0123456789abcdef" for character in value)
    )
    if (
        not valid_digest(root_id) or not valid_digest(manifest_id)
        or type(root_bytes) is not int or root_bytes <= 0
        or root_bytes > MAX_EXPANDED_BYTES
    ):
        raise ValueError("prepared.json contains an invalid system-image reference.")

    manifest_path = root / "root-image" / f"{manifest_id}.parts.json"
    if manifest_path.stat().st_size > 1024 * 1024:
        raise ValueError("System-image parts manifest exceeds the size limit.")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(manifest, dict):
        raise ValueError("System-image parts manifest is invalid.")
    parts = manifest.get("parts")
    if (
        manifest.get("id") != root_id or manifest.get("bytes") != root_bytes
        or not isinstance(parts, list) or len(parts) != EXPECTED_ROOT_PARTS
    ):
        raise ValueError("System-image parts manifest is invalid.")

    expected_offset = 0
    for part in parts:
        digest = part.get("encodedSha256") if isinstance(part, dict) else None
        decoded_digest = part.get("sha256") if isinstance(part, dict) else None
        offset = part.get("offset") if isinstance(part, dict) else None
        decoded_bytes = part.get("bytes") if isinstance(part, dict) else None
        encoded_bytes = part.get("encodedBytes") if isinstance(part, dict) else None
        if (
            not isinstance(digest, str) or len(digest) != 64
            or any(c not in "0123456789abcdef" for c in digest)
            or not isinstance(decoded_digest, str) or len(decoded_digest) != 64
            or any(c not in "0123456789abcdef" for c in decoded_digest)
            or type(offset) is not int or offset != expected_offset
            or type(decoded_bytes) is not int or decoded_bytes <= 0
            or type(encoded_bytes) is not int or not 0 < encoded_bytes <= MAX_EXPANDED_BYTES
            or expected_offset + decoded_bytes > root_bytes
        ):
            raise ValueError("System-image parts manifest contains invalid bounds.")
        part_path = root / "root-image" / f"{digest}.part.gz"
        if not part_path.is_file() or part_path.stat().st_size != encoded_bytes:
            raise ValueError(f"Missing or wrong-sized system-image part: {digest}")
        hasher = hashlib.sha256()
        with part_path.open("rb") as source:
            while chunk := source.read(1024 * 1024):
                hasher.update(chunk)
        if hasher.hexdigest() != digest:
            raise ValueError(f"System-image SHA-256 mismatch: {digest}")
        decoded_total = 0
        decoded_hasher = hashlib.sha256()
        with gzip.open(part_path, "rb") as source:
            while chunk := source.read(min(1024 * 1024, decoded_bytes - decoded_total + 1)):
                decoded_total += len(chunk)
                if decoded_total > decoded_bytes:
                    raise ValueError(f"System-image part expands beyond its declared size: {digest}")
                decoded_hasher.update(chunk)
        if decoded_total != decoded_bytes or decoded_hasher.hexdigest() != decoded_digest:
            raise ValueError(f"System-image decoded size or SHA-256 mismatch: {digest}")
        expected_offset += decoded_bytes

    if expected_offset != root_bytes:
        raise ValueError("System-image part sizes do not match the declared total.")
    return {"files": len(list(root.rglob("*"))), "root_parts": len(parts), "root_bytes": root_bytes}


def download_archive(destination: Path) -> None:
    request = urllib.request.Request(
        ARCHIVE_URL,
        headers={"User-Agent": "RunEverything-SiLike-installer/1.0"},
    )
    total = 0
    with urllib.request.urlopen(request, timeout=300) as response, destination.open("xb") as output:
        declared = response.headers.get("Content-Length")
        if declared and (not declared.isdigit() or int(declared) > MAX_ARCHIVE_BYTES):
            raise ValueError("Upstream archive exceeds the 200 MB download limit.")
        while chunk := response.read(1024 * 1024):
            total += len(chunk)
            if total > MAX_ARCHIVE_BYTES:
                raise ValueError("Upstream archive exceeds the 200 MB download limit.")
            output.write(chunk)
    if total == 0:
        raise ValueError("Upstream returned an empty archive.")


def install(repository_root: Path) -> dict[str, int]:
    parent = repository_root / "local-runtime"
    parent.mkdir(parents=True, exist_ok=True)
    destination = parent / "silike"
    if destination.is_symlink():
        raise ValueError("The local SiLike destination is a symlink; refusing to replace it.")

    with tempfile.TemporaryDirectory(prefix=".silike-install-", dir=parent) as temporary:
        work = Path(temporary)
        archive = work / "upstream.zip"
        staging = work / "assets"
        staging.mkdir()
        print(f"Downloading pinned SiLike commit {UPSTREAM_COMMIT}...")
        download_archive(archive)
        print("Extracting SiLike assets and downloading the validated Metal AIR bridge...")
        extract_pinned_assets(archive, staging)
        bridge_tag = download_browser_bridge(staging)
        patcher = Path(__file__).with_name("patch-silike-gpu.py")
        subprocess.run([sys.executable, str(patcher), str(staging / "gpu.js")], check=True)
        print(f"Installed browser Metal bridge release {bridge_tag}.")
        summary = validate_assets(staging)

        readme = destination / "README.md"
        if readme.is_file():
            shutil.copy2(readme, staging / "README.md")

        backup = parent / f".silike-backup-{uuid.uuid4().hex}"
        moved_old = False
        try:
            if destination.exists():
                os.replace(destination, backup)
                moved_old = True
            os.replace(staging, destination)
        except Exception:
            if moved_old and not destination.exists():
                os.replace(backup, destination)
            raise
        finally:
            if backup.exists():
                shutil.rmtree(backup, ignore_errors=True)
    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--yes", action="store_true", help="Confirm local download without an interactive prompt.")
    parser.add_argument("--skip-api-check", action="store_true", help="Do not query the local RunEverything API after installation.")
    parser.add_argument("--api-url", default="http://127.0.0.1:8000")
    args = parser.parse_args()

    print("RunEverything — local SiLike IPA runtime installer")
    print(f"Source: rippleicethorn/SiLike-Android at {UPSTREAM_COMMIT}")
    print("The upstream runtime and system image do not have a clear redistribution grant.")
    print("This installs the pinned assets locally only; it does not add them to Git.")
    if not args.yes:
        try:
            confirmation = input('Type DESCARGAR to continue: ')
        except EOFError:
            confirmation = ""
        if confirmation != "DESCARGAR":
            print("Cancelled; no files were downloaded.")
            return 1

    repository_root = Path(__file__).resolve().parents[1]
    try:
        summary = install(repository_root)
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    print(f"Installed locally: {summary['files']} files, {summary['root_parts']} image parts, {summary['root_bytes']} decoded bytes.")
    if not args.skip_api_check:
        try:
            with urllib.request.urlopen(f"{args.api_url.rstrip('/')}/api/ios/runtime/health", timeout=5) as response:
                health = json.loads(response.read().decode("utf-8"))
            if not health.get("available"):
                print("API is running, but SiLike health checks are not ready: " + ", ".join(health.get("missing", [])))
                return 2
            print("Local API reports SiLike runtime ready.")
        except Exception as exc:
            print(f"Assets installed. Start/restart the local API, then check /api/ios/runtime/health ({exc}).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
