from __future__ import annotations

import gzip
import hashlib
import json
import plistlib
import hmac
import os
import secrets
import re
import subprocess
import struct
import time
import uuid
import zlib
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any

from .apk import inspect_apk
from .dmg import inspect_dmg

import httpx
from starlette.background import BackgroundTask
from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from pydantic import BaseModel, Field
from fastapi.responses import FileResponse, HTMLResponse, Response
from fastapi.middleware.cors import CORSMiddleware

APP_DIR = Path(__file__).resolve().parent
UPLOAD_DIR = Path(os.environ.get("RUNEVERYTHING_UPLOAD_DIR", APP_DIR.parent / "uploads"))
SILIKE_ASSETS_DIR = Path(os.environ.get("RUNEVERYTHING_SILIKE_ASSETS_DIR", APP_DIR.parent.parent / "local-runtime" / "silike"))
MAX_UPLOAD_BYTES = int(os.environ.get("RUNEVERYTHING_MAX_UPLOAD_BYTES", 512 * 1024 * 1024))
MAX_SILIKE_MANIFEST_BYTES = 1024 * 1024
MAX_SILIKE_ROOT_BYTES = 200 * 1024 * 1024
PACKAGE_NAME = re.compile(r"^[a-z0-9][a-z0-9+.-]+$")
FILE_ID = re.compile(r"^[a-f0-9]{32}$")
SILIKE_SESSION_ID = re.compile(r"^[a-f0-9]{32}$")
DEB_FIELDS = (
    "Package", "Version", "Architecture", "Maintainer",
    "Installed-Size", "Depends", "Description",
)

UPLOAD_DIR.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="RunEverything API", version="0.2.0")

allowed_origins = [
    origin.strip()
    for origin in os.environ.get(
        "RUNEVERYTHING_ALLOWED_ORIGINS",
        "https://ftrevino739-ctrl.github.io,http://localhost:8000,http://127.0.0.1:8000",
    ).split(",")
    if origin.strip()
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "DELETE"],
    allow_headers=["Content-Type", "Authorization"],
    expose_headers=[
        "Cross-Origin-Opener-Policy",
        "Cross-Origin-Embedder-Policy",
        "Cross-Origin-Resource-Policy",
    ],
)

def runner_is_configured() -> bool:
    return all(
        os.getenv(name, "").strip()
        for name in (
            "RUNEVERYTHING_INTERNAL_TOKEN",
            "RUNEVERYTHING_RUNNER_URL",
            "RUNEVERYTHING_RUNNER_TOKEN",
        )
    )


@app.get("/api/health")
async def health() -> dict[str, str]:
    if not runner_is_configured():
        return {
            "status": "degraded",
            "service": "RunEverything API",
            "execution": "not-configured",
            "desktop_transport": "png-snapshots",
        }
    try:
        response = await call_runner("GET", "/internal/health")
        runner_status = response.json().get("status")
    except HTTPException:
        runner_status = "unavailable"
    return {
        "status": "ok" if runner_status == "ok" else "degraded",
        "service": "RunEverything API",
        "execution": "session-gateway" if runner_status == "ok" else "runner-unavailable",
        "desktop_transport": "png-snapshots",
    }



def resolve_silike_asset(asset_path: str) -> Path:
    """Resolve a local SiLike asset while preventing traversal and symlink escapes."""
    root = SILIKE_ASSETS_DIR.resolve()
    try:
        candidate = (root / asset_path).resolve(strict=True)
    except OSError as exc:
        raise HTTPException(status_code=404, detail="SiLike runtime asset not found") from exc
    if not candidate.is_relative_to(root) or not candidate.is_file():
        raise HTTPException(status_code=404, detail="SiLike runtime asset not found")
    return candidate


def scope_silike_session_script(asset_name: str, source: str) -> str:
    """Give each RunEverything IPA upload a separate SiLike guest-state namespace."""
    if asset_name == "storage.js":
        replacements = (
            (
                "async function directory() {\n    return (await navigator.storage.getDirectory()).getDirectoryHandle('silike', {create: true});\n}",
                """async function directory() {
    const session = globalThis.__runeverythingSession;
    const name = typeof session === 'string' && /^[a-f0-9]{32}$/.test(session)
        ? `runeverything-silike-${session}` : 'silike';
    return (await navigator.storage.getDirectory()).getDirectoryHandle(name, {create: true});
}""",
            ),
            (
                "function stateRev() {\n    try { return localStorage.getItem('silike.stateRev') ?? '0'; } catch { return '0'; }\n}\n\nfunction bumpStateRev() {\n    try { localStorage.setItem('silike.stateRev', String((Number(localStorage.getItem('silike.stateRev')) || 0) + 1)); } catch {}\n}",
                """function stateRevisionKey() {
    const session = globalThis.__runeverythingSession;
    return typeof session === 'string' && /^[a-f0-9]{32}$/.test(session)
        ? `runeverything.silike.${session}.stateRev` : 'silike.stateRev';
}

function stateRev() {
    try { return localStorage.getItem(stateRevisionKey()) ?? '0'; } catch { return '0'; }
}

function bumpStateRev() {
    try {
        const key = stateRevisionKey();
        localStorage.setItem(key, String((Number(localStorage.getItem(key)) || 0) + 1));
    } catch {}
}""",
            ),
        )
    elif asset_name == "preparation.js":
        replacements = ((
            "    const bundleWorkerURL = URL.createObjectURL(bundleReader);",
            """    let bundleWorkerBlob = bundleReader;
    const session = globalThis.__runeverythingSession;
    if (typeof session === 'string' && /^[a-f0-9]{32}$/.test(session)) {
        const workerSource = await bundleReader.text();
        const sharedDirectory = "const silike = await root.getDirectoryHandle('silike', {create: true});";
        const scopedDirectory = `const silike = await root.getDirectoryHandle('runeverything-silike-${session}', {create: true});`;
        if (workerSource.split(sharedDirectory).length !== 2) {
            throw new Error('Pinned SiLike bundle worker does not match the expected session-scoping anchor.');
        }
        bundleWorkerBlob = new Blob([workerSource.replace(sharedDirectory, scopedDirectory)], {type: 'text/javascript'});
    }
    const bundleWorkerURL = URL.createObjectURL(bundleWorkerBlob);""",
        ),)
    elif asset_name == "home.js":
        replacements = ((
            "const ORDER_KEY = 'silike-home-order';",
            """const ORDER_KEY = (() => {
    const session = globalThis.__runeverythingSession;
    return typeof session === 'string' && /^[a-f0-9]{32}$/.test(session)
        ? `silike-home-order-${session}` : 'silike-home-order';
})();""",
        ),)
    elif asset_name == "silike.js":
        replacements = ((
            "    const key = 'silike.samples';",
            """    const session = globalThis.__runeverythingSession;
    const key = typeof session === 'string' && /^[a-f0-9]{32}$/.test(session)
        ? `silike.samples.${session}` : 'silike.samples';""",
        ),)
    else:
        return source

    for original, scoped in replacements:
        if source.count(original) != 1:
            raise HTTPException(
                status_code=503,
                detail=f"Pinned SiLike {asset_name} does not match the expected session-scoping anchor",
            )
        source = source.replace(original, scoped, 1)
    return source


def silike_asset_response(asset_path: str, *, document: bool = False) -> Response:
    path = resolve_silike_asset(asset_path)
    headers = {
        "Cross-Origin-Resource-Policy": "same-origin",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
    }
    if document:
        headers.update({
            "Cross-Origin-Opener-Policy": "same-origin",
            "Cross-Origin-Embedder-Policy": "require-corp",
        })
    elif path.suffix.lower() in {".js", ".mjs"}:
        # Dedicated Worker scripts must opt into the same cross-origin
        # isolation policy as the document when COEP=require-corp is active.
        headers["Cross-Origin-Embedder-Policy"] = "require-corp"

    if path.name in {"storage.js", "preparation.js", "home.js", "silike.js"}:
        try:
            source = path.read_text(encoding="utf-8")
        except (OSError, UnicodeError) as exc:
            raise HTTPException(status_code=503, detail="SiLike session script could not be read") from exc
        return Response(
            content=scope_silike_session_script(path.name, source),
            media_type="text/javascript",
            headers=headers,
        )
    return FileResponse(path, headers=headers)


@app.get("/api/ios/runtime/health")
async def ios_runtime_health() -> dict[str, Any]:
    """Report readiness only when the pinned SiLike runtime payload is structurally usable."""
    missing: list[str] = []
    prepared: dict[str, Any] = {}
    for name in ("index.html", "silike.js", "silike.css", "gpu.js", "prepared.json"):
        try:
            resolve_silike_asset(name)
        except HTTPException:
            missing.append(name)

    try:
        prepared_path = resolve_silike_asset("prepared.json")
        if prepared_path.stat().st_size > MAX_SILIKE_MANIFEST_BYTES:
            raise ValueError("prepared.json exceeds the manifest size limit")
        prepared = json.loads(prepared_path.read_text(encoding="utf-8"))
        if not isinstance(prepared, dict):
            raise ValueError("prepared.json must be an object")
    except (HTTPException, OSError, UnicodeError, ValueError, TypeError):
        missing.append("prepared.json (valid runtime manifest)")
        prepared = {}

    runtime = prepared.get("runtime", {}) if isinstance(prepared, dict) else {}
    runtime_id = runtime.get("id") if isinstance(runtime, dict) else None
    runtime_base = runtime.get("base") if isinstance(runtime, dict) else None
    runtime_ok = False
    if not isinstance(runtime_id, str) or not re.fullmatch(r"[a-f0-9]{64}", runtime_id):
        missing.append("runtime id in prepared.json")
    elif runtime_base != f"./runtime/{runtime_id}/":
        missing.append("runtime base in prepared.json")
    else:
        runtime_files = (
            "silike-runtime.js", "silike-runtime.wasm",
            "silike-shaders.js", "silike-shaders.wasm",
            "neo_wgsl.wasm", "bundle_fetch.js", "image_fetch.js",
        )
        runtime_ok = True
        for name in runtime_files:
            asset = f"runtime/{runtime_id}/{name}"
            try:
                path = resolve_silike_asset(asset)
                if path.stat().st_size <= 0:
                    raise ValueError("empty")
                if name.endswith(".wasm"):
                    with path.open("rb") as stream:
                        if stream.read(4) != b"\x00asm":
                            raise ValueError("invalid WebAssembly header")
            except (HTTPException, OSError, ValueError):
                runtime_ok = False
                missing.append(f"{asset} (missing, empty or invalid)")
    
    root = prepared.get("root", {}) if isinstance(prepared, dict) else {}
    root_url = root.get("url") if isinstance(root, dict) else None
    root_id = root.get("id") if isinstance(root, dict) else None
    root_bytes = root.get("bytes") if isinstance(root, dict) else None
    root_prefix = "./root-image/"
    root_suffix = ".parts.json"
    root_name = root_url[len(root_prefix):-len(root_suffix)] if isinstance(root_url, str) else ""
    valid_root_url = (
        isinstance(root_url, str)
        and root_url.startswith(root_prefix)
        and root_url.endswith(root_suffix)
        and len(root_name) == 64
        and all(character in "0123456789abcdef" for character in root_name)
        and isinstance(root_id, str) and len(root_id) == 64
        and all(character in "0123456789abcdef" for character in root_id)
        and type(root_bytes) is int and 0 < root_bytes <= MAX_SILIKE_ROOT_BYTES
    )
    root_ok = False
    if not valid_root_url:
        missing.append("root image manifest reference in prepared.json")
    else:
        try:
            manifest_path = resolve_silike_asset(root_url[2:])
            if manifest_path.stat().st_size > MAX_SILIKE_MANIFEST_BYTES:
                raise ValueError("root image parts manifest exceeds the size limit")
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            parts = manifest.get("parts", []) if isinstance(manifest, dict) else []
            if (
                not isinstance(manifest, dict)
                or manifest.get("id") != root_id
                or type(manifest.get("bytes")) is not int
                or manifest.get("bytes") != root_bytes
                or not isinstance(parts, list) or not parts or len(parts) > 128
            ):
                raise ValueError("invalid root image parts manifest")
            expected_offset = 0
            root_ok = True
            for part in parts:
                encoded_hash = part.get("encodedSha256") if isinstance(part, dict) else None
                decoded_hash = part.get("sha256") if isinstance(part, dict) else None
                offset = part.get("offset") if isinstance(part, dict) else None
                decoded_bytes = part.get("bytes") if isinstance(part, dict) else None
                encoded_bytes = part.get("encodedBytes") if isinstance(part, dict) else None
                if (
                    not isinstance(encoded_hash, str)
                    or not re.fullmatch(r"[a-f0-9]{64}", encoded_hash)
                    or not isinstance(decoded_hash, str)
                    or not re.fullmatch(r"[a-f0-9]{64}", decoded_hash)
                    or type(offset) is not int or offset != expected_offset
                    or type(decoded_bytes) is not int or decoded_bytes <= 0
                    or type(encoded_bytes) is not int or not 0 < encoded_bytes <= MAX_SILIKE_ROOT_BYTES
                    or expected_offset + decoded_bytes > root_bytes
                ):
                    root_ok = False
                    missing.append("root image part manifest entry (invalid bounds or hash)")
                    continue
                part_name = f"root-image/{encoded_hash}.part.gz"
                try:
                    part_path = resolve_silike_asset(part_name)
                    if part_path.stat().st_size != encoded_bytes:
                        raise ValueError("encoded part size mismatch")
                    digest = hashlib.sha256()
                    with part_path.open("rb") as stream:
                        first = stream.read(2)
                        digest.update(first)
                        while chunk := stream.read(1024 * 1024):
                            digest.update(chunk)
                    if first != b"\x1f\x8b":
                        raise ValueError("part is not gzip data")
                    if digest.hexdigest() != encoded_hash:
                        raise ValueError("encoded part SHA-256 mismatch")
                    decoded_total = 0
                    decoded_digest = hashlib.sha256()
                    with gzip.open(part_path, "rb") as decoded:
                        while True:
                            chunk = decoded.read(min(1024 * 1024, decoded_bytes - decoded_total + 1))
                            if not chunk:
                                break
                            decoded_total += len(chunk)
                            if decoded_total > decoded_bytes:
                                raise ValueError("decoded part exceeds its declared size")
                            decoded_digest.update(chunk)
                    if decoded_total != decoded_bytes or decoded_digest.hexdigest() != decoded_hash:
                        raise ValueError("decoded part size or SHA-256 does not match its manifest")
                except (HTTPException, OSError, EOFError, ValueError, zlib.error):
                    root_ok = False
                    missing.append(f"{part_name} (missing, wrong size or invalid gzip)")
                expected_offset += decoded_bytes
            if expected_offset != root_bytes:
                root_ok = False
                missing.append("root image part sizes do not match the declared image size")
        except (HTTPException, OSError, UnicodeError, ValueError, TypeError):
            root_ok = False
            missing.append("root image parts manifest or payload")

    available = not missing and runtime_ok and root_ok
    return {
        "runtime": "silike",
        "available": available,
        "status": "ready" if available else "assets-invalid-or-missing",
        "missing": missing,
        "checks": {
            "runtime_files": runtime_ok,
            "root_image_parts": root_ok,
            "document_isolation_headers_configured": True,
            "guest_networking": "not-implemented",
        },
        "launch_url": "/ios-runtime/" if available else None,
    }


@app.get("/ios-runtime/", include_in_schema=False)
async def ios_runtime_index(session: str | None = None) -> HTMLResponse:
    if session is not None and not SILIKE_SESSION_ID.fullmatch(session):
        raise HTTPException(status_code=400, detail="Invalid IPA browser session ID")
    index_path = resolve_silike_asset("index.html")
    try:
        document = index_path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        raise HTTPException(status_code=503, detail="SiLike index document could not be read") from exc

    session_tag = (
        f"<script>globalThis.__runeverythingSession = {json.dumps(session or '')};</script>"
    )
    if "globalThis.__runeverythingSession" not in document:
        lowered = document.lower()
        head_start = lowered.find("<head")
        head_tag_end = lowered.find(">", head_start) if head_start >= 0 else -1
        body_end = lowered.rfind("</body>")
        insertion = head_tag_end + 1 if head_tag_end >= 0 else body_end
        if insertion >= 0:
            document = document[:insertion] + f"  {session_tag}\n" + document[insertion:]
        else:
            document = session_tag + "\n" + document

    bridge_tag = '<script src="/ios-runtime-bridge.js"></script>'
    if bridge_tag not in document:
        lowered = document.lower()
        body_end = lowered.rfind("</body>")
        html_end = lowered.rfind("</html>")
        insertion = body_end if body_end >= 0 else html_end
        if insertion >= 0:
            document = document[:insertion] + f"  {bridge_tag}\n" + document[insertion:]
        else:
            document = document.rstrip() + f"\n{bridge_tag}\n"
    return HTMLResponse(
        content=document,
        headers={
            "Cross-Origin-Opener-Policy": "same-origin",
            "Cross-Origin-Embedder-Policy": "require-corp",
            "Cross-Origin-Resource-Policy": "same-origin",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        },
    )


@app.get("/ios-runtime-bridge.js", include_in_schema=False)
async def ios_runtime_bridge() -> FileResponse:
    bridge = APP_DIR / "ios_runtime_bridge.js"
    if not bridge.is_file():
        raise HTTPException(status_code=503, detail="Local IPA bridge is not installed")
    return FileResponse(
        bridge,
        media_type="text/javascript",
        headers={
            "Cross-Origin-Resource-Policy": "same-origin",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        },
    )


@app.get("/ios-runtime/{asset_path:path}", include_in_schema=False)
async def ios_runtime_asset(asset_path: str) -> FileResponse:
    return silike_asset_response(asset_path)

def parse_deb_metadata(output: str) -> dict[str, str]:
    """Parse dpkg-deb control output without evaluating package content."""
    metadata: dict[str, str] = {}
    current_key: str | None = None
    for line in output.splitlines():
        if line[:1].isspace() and current_key:
            metadata[current_key] += "\n" + line.strip()
        elif ": " in line:
            key, value = line.split(": ", 1)
            if key in DEB_FIELDS:
                metadata[key] = value
                current_key = key
            else:
                current_key = None
        else:
            current_key = None
    return metadata



def _macho_architecture(cpu_type: int) -> str:
    return {
        0x0100000C: "ARM64",
        0x0200000C: "ARM64_32",
        0x01000007: "x86_64",
        12: "ARM",
        7: "x86",
    }.get(cpu_type, f"CPU type {cpu_type}")


def _inspect_thin_macho_header(data: bytes) -> dict[str, str]:
    """Inspect one thin 32/64-bit Mach-O header without loading or executing it."""
    result = {
        "Mach-O Format": "Unrecognized",
        "Mach-O Architecture": "Unknown",
        "Mach-O iOS Minimum": "Unknown",
        "Mach-O SDK": "Unknown",
        "Mach-O Code Signature": "Not present",
        "Mach-O Encryption": "Unknown",
        "Mach-O Linked Libraries": "None",
    }
    if len(data) < 4:
        return result

    magic = data[:4]
    if magic in {bytes((0xCF, 0xFA, 0xED, 0xFE)), bytes((0xFE, 0xED, 0xFA, 0xCF))}:
        endian = "<" if magic[0] == 0xCF else ">"
        is_64 = True
        header_size = 32
        header_format = endian + "IiiIIIII"
    elif magic in {bytes((0xCE, 0xFA, 0xED, 0xFE)), bytes((0xFE, 0xED, 0xFA, 0xCE))}:
        endian = "<" if magic[0] == 0xCE else ">"
        is_64 = False
        header_size = 28
        header_format = endian + "IiiIIII"
    else:
        return result

    try:
        header = struct.unpack_from(header_format, data, 0)
        _magic, cpu_type, _subtype, _filetype, ncmds, sizeofcmds = header[:6]
    except struct.error:
        return result

    result["Mach-O Format"] = "64-bit Mach-O" if is_64 else "32-bit Mach-O"
    result["Mach-O Architecture"] = _macho_architecture(cpu_type)

    command_end = header_size + sizeofcmds
    if ncmds > 65536 or sizeofcmds > 4 * 1024 * 1024 or command_end > len(data):
        result["Mach-O Format"] = result["Mach-O Format"] + " (load commands exceed inspection limit)"
        return result

    def version(value: int) -> str:
        return f"{(value >> 16) & 0xffff}.{(value >> 8) & 0xff}.{value & 0xff}"

    position = header_size
    encryption_seen = False
    encrypted = False
    linked_libraries: set[str] = set()
    for _index in range(ncmds):
        if position + 8 > command_end:
            result["Mach-O Format"] = result["Mach-O Format"] + " (malformed load commands)"
            return result
        command, command_size = struct.unpack_from(endian + "II", data, position)
        if command_size < 8 or position + command_size > command_end:
            result["Mach-O Format"] = result["Mach-O Format"] + " (malformed load commands)"
            return result

        if command in {0x0C, 0x20, 0x80000018, 0x8000001F, 0x80000023} and command_size >= 24:
            # LC_LOAD_DYLIB / LAZY / WEAK / REEXPORT / UPWARD_DYLIB.
            name_offset = struct.unpack_from(endian + "I", data, position + 8)[0]
            if 24 <= name_offset < command_size:
                raw_name = data[position + name_offset:position + command_size].split(bytes((0,)), 1)[0]
                if raw_name:
                    linked_libraries.add(raw_name[:512].decode("utf-8", "replace"))
        if command == 0x1D and command_size >= 16:  # LC_CODE_SIGNATURE
            result["Mach-O Code Signature"] = "Present (LC_CODE_SIGNATURE)"
        elif command == 0x21 and command_size >= 20:  # LC_ENCRYPTION_INFO (32-bit)
            _cryptoff, _cryptsize, cryptid = struct.unpack_from(endian + "III", data, position + 8)
            encryption_seen = True
            encrypted = encrypted or cryptid != 0
        elif command == 0x2C and command_size >= 24:  # LC_ENCRYPTION_INFO_64
            _cryptoff, _cryptsize, cryptid, _pad = struct.unpack_from(
                endian + "IIII", data, position + 8
            )
            encryption_seen = True
            encrypted = encrypted or cryptid != 0
        elif command == 0x32 and command_size >= 24:  # LC_BUILD_VERSION
            _cmd, _size, platform_id, minos, sdk, _ntools = struct.unpack_from(
                endian + "IIIIII", data, position
            )
            if platform_id in {2, 7}:  # iOS and iOS Simulator
                result["Mach-O iOS Minimum"] = version(minos)
                result["Mach-O SDK"] = version(sdk)
        elif command == 0x25 and command_size >= 16:  # LC_VERSION_MIN_IPHONEOS
            _cmd, _size, minos, sdk = struct.unpack_from(
                endian + "IIII", data, position
            )
            result["Mach-O iOS Minimum"] = version(minos)
            result["Mach-O SDK"] = version(sdk)

        position += command_size

    if encryption_seen:
        result["Mach-O Encryption"] = "Encrypted" if encrypted else "Not encrypted (cryptid=0)"
    if linked_libraries:
        result["Mach-O Linked Libraries"] = ", ".join(sorted(linked_libraries))[:4096]
    return result


def inspect_macho_header(data: bytes, *, total_size: int | None = None) -> dict[str, str]:
    """Inspect thin or universal Mach-O metadata using bounded, non-executing reads."""
    default = {
        "Mach-O Format": "Unrecognized",
        "Mach-O Architecture": "Unknown",
        "Mach-O iOS Minimum": "Unknown",
        "Mach-O SDK": "Unknown",
        "Mach-O Code Signature": "Not present",
        "Mach-O Encryption": "Unknown",
        "Mach-O Linked Libraries": "None",
    }
    fat_formats = {
        bytes((0xCA, 0xFE, 0xBA, 0xBE)): (">", False),
        bytes((0xBE, 0xBA, 0xFE, 0xCA)): ("<", False),
        bytes((0xCA, 0xFE, 0xBA, 0xBF)): (">", True),
        bytes((0xBF, 0xBA, 0xFE, 0xCA)): ("<", True),
    }
    fat = fat_formats.get(data[:4])
    if fat is None:
        return _inspect_thin_macho_header(data)

    endian, is_64 = fat
    if len(data) < 8:
        return {**default, "Mach-O Format": "Universal Mach-O (truncated fat header)"}
    try:
        architecture_count = struct.unpack_from(endian + "I", data, 4)[0]
    except struct.error:
        return {**default, "Mach-O Format": "Universal Mach-O (invalid fat header)"}

    entry_size = 32 if is_64 else 20
    table_end = 8 + architecture_count * entry_size
    full_size = len(data) if total_size is None else total_size
    if architecture_count < 1 or architecture_count > 16 or table_end > len(data):
        return {**default, "Mach-O Format": "Universal Mach-O (invalid architecture table)"}

    slices: list[dict[str, str]] = []
    table_architectures: list[str] = []
    incomplete = False
    for index in range(architecture_count):
        entry_offset = 8 + index * entry_size
        try:
            if is_64:
                cpu_type, _subtype, offset, size, _align, _reserved = struct.unpack_from(
                    endian + "iiQQII", data, entry_offset
                )
            else:
                cpu_type, _subtype, offset, size, _align = struct.unpack_from(
                    endian + "iiIII", data, entry_offset
                )
        except struct.error:
            incomplete = True
            continue

        architecture = _macho_architecture(cpu_type)
        if architecture not in table_architectures:
            table_architectures.append(architecture)
        if offset < table_end or size < 28 or offset + size > full_size or offset >= len(data):
            incomplete = True
            continue

        slice_end = min(offset + size, len(data))
        slice_metadata = _inspect_thin_macho_header(data[offset:slice_end])
        if slice_metadata["Mach-O Format"] not in {"32-bit Mach-O", "64-bit Mach-O"}:
            incomplete = True
            continue
        slices.append(slice_metadata)

    architectures = ", ".join(table_architectures) if table_architectures else "Unknown"
    result = {
        **default,
        "Mach-O Format": (
            f"Universal Mach-O ({architecture_count} architectures)"
            if not incomplete and len(slices) == architecture_count
            else f"Universal Mach-O ({architecture_count} architectures; inspection incomplete)"
        ),
        "Mach-O Architecture": architectures,
    }
    if slices:
        encryption_states = [item["Mach-O Encryption"] for item in slices]
        if "Encrypted" in encryption_states:
            result["Mach-O Encryption"] = "Encrypted"
        elif not incomplete and len(slices) == architecture_count and all(
            state == "Not encrypted (cryptid=0)" for state in encryption_states
        ):
            result["Mach-O Encryption"] = "Not encrypted (all slices cryptid=0)"

        if any(item["Mach-O Code Signature"] == "Present (LC_CODE_SIGNATURE)" for item in slices):
            result["Mach-O Code Signature"] = "Present (LC_CODE_SIGNATURE)"
        elif not incomplete and len(slices) == architecture_count:
            result["Mach-O Code Signature"] = "Not present"
        else:
            result["Mach-O Code Signature"] = "Unknown"

        for key in ("Mach-O iOS Minimum", "Mach-O SDK"):
            values = sorted({item[key] for item in slices if item[key] != "Unknown"})
            if values:
                result[key] = ", ".join(values)
        libraries = sorted({
            library
            for item in slices
            if item["Mach-O Linked Libraries"] != "None"
            for library in item["Mach-O Linked Libraries"].split(", ")
        })
        if libraries:
            result["Mach-O Linked Libraries"] = ", ".join(libraries)[:4096]

    return result

def inspect_ipa(path: Path) -> dict[str, str]:
    """Validate IPA structure and inspect bounded Mach-O metadata without execution."""
    max_entries = 30000
    max_expanded_bytes = 1024 * 1024 * 1024
    max_info_plist_bytes = 2 * 1024 * 1024
    max_macho_header_bytes = 4 * 1024 * 1024 + 32
    try:
        with zipfile.ZipFile(path) as archive:
            entries = archive.infolist()
            if not entries or len(entries) > max_entries:
                raise HTTPException(status_code=422, detail="IPA archive has an invalid number of entries")

            seen: set[str] = set()
            expanded = 0
            app_info_paths: list[str] = []
            extension_info_paths: list[str] = []
            for entry in entries:
                name = entry.filename
                pure = PurePosixPath(name)
                if (
                    not name or chr(0) in name or chr(92) in name
                    or name.startswith("/") or pure.is_absolute()
                    or any(part in {"", ".", ".."} for part in name.rstrip("/").split("/"))
                ):
                    raise HTTPException(status_code=422, detail="IPA contains an unsafe archive path")
                normalized = str(pure).casefold()
                if normalized in seen:
                    raise HTTPException(status_code=422, detail="IPA contains duplicate archive paths")
                seen.add(normalized)

                unix_mode = (entry.external_attr >> 16) & 0xFFFF
                if unix_mode and (unix_mode & 0o170000) == 0o120000:
                    raise HTTPException(status_code=422, detail="IPA contains a symbolic link")
                if entry.flag_bits & 0x1:
                    raise HTTPException(status_code=422, detail="Encrypted ZIP entries are not supported")

                if not entry.is_dir():
                    expanded += entry.file_size
                    if expanded > max_expanded_bytes:
                        raise HTTPException(status_code=413, detail="IPA expands beyond the inspection limit")
                    if entry.file_size > 1024 * 1024 and entry.compress_size == 0:
                        raise HTTPException(status_code=422, detail="IPA contains an invalid compressed entry")
                    if entry.compress_size and entry.file_size / entry.compress_size > 200:
                        raise HTTPException(status_code=422, detail="IPA contains a suspicious compression ratio")

                parts = pure.parts
                if (
                    len(parts) == 3 and parts[0] == "Payload"
                    and parts[1].endswith(".app") and parts[2] == "Info.plist"
                    and not entry.is_dir()
                ):
                    app_info_paths.append(name)
                elif (
                    len(parts) == 5 and parts[0] == "Payload"
                    and parts[1].endswith(".app") and parts[2] == "PlugIns"
                    and parts[3].endswith(".appex") and parts[4] == "Info.plist"
                    and not entry.is_dir()
                ):
                    extension_info_paths.append(name)

            if len(app_info_paths) != 1:
                raise HTTPException(status_code=422, detail="IPA must contain exactly one Payload/*.app/Info.plist")

            info_path = app_info_paths[0]
            app_root = info_path.rsplit("/", 1)[0]
            info_entry = archive.getinfo(info_path)
            if info_entry.file_size > max_info_plist_bytes:
                raise HTTPException(status_code=422, detail="App Info.plist exceeds the inspection limit")
            try:
                info = plistlib.loads(archive.read(info_entry))
            except (plistlib.InvalidFileException, ValueError, TypeError, zipfile.BadZipFile) as exc:
                raise HTTPException(status_code=422, detail="IPA contains an invalid Info.plist") from exc
            if not isinstance(info, dict):
                raise HTTPException(status_code=422, detail="App Info.plist must contain a dictionary")

            bundle_id = info.get("CFBundleIdentifier")
            executable = info.get("CFBundleExecutable")
            if not isinstance(bundle_id, str) or not re.fullmatch(r"[A-Za-z0-9.-]{1,255}", bundle_id):
                raise HTTPException(status_code=422, detail="IPA is missing a valid bundle identifier")
            if not isinstance(executable, str) or not re.fullmatch(r"[A-Za-z0-9._-]{1,255}", executable):
                raise HTTPException(status_code=422, detail="IPA is missing a valid app executable name")
            executable_path = f"{app_root}/{executable}"
            try:
                executable_entry = archive.getinfo(executable_path)
            except KeyError as exc:
                raise HTTPException(status_code=422, detail="IPA app executable is missing from its bundle") from exc
            if executable_entry.is_dir() or executable_entry.file_size == 0:
                raise HTTPException(status_code=422, detail="IPA app executable is empty or invalid")

            with archive.open(executable_entry) as executable_stream:
                macho_prefix = executable_stream.read(min(executable_entry.file_size, max_macho_header_bytes))
            macho = inspect_macho_header(macho_prefix, total_size=executable_entry.file_size)

            # Inspect every embedded Mach-O in this app bundle as well as the
            # main executable. A clear main binary must not hide an encrypted
            # framework, extension or injected dynamic library.
            macho_magic_values = {
                bytes((0xCF, 0xFA, 0xED, 0xFE)), bytes((0xFE, 0xED, 0xFA, 0xCF)),
                bytes((0xCE, 0xFA, 0xED, 0xFE)), bytes((0xFE, 0xED, 0xFA, 0xCE)),
                bytes((0xCA, 0xFE, 0xBA, 0xBE)), bytes((0xBE, 0xBA, 0xFE, 0xCA)),
                bytes((0xCA, 0xFE, 0xBA, 0xBF)), bytes((0xBF, 0xBA, 0xFE, 0xCA)),
            }
            max_bundle_macho_files = 512
            max_bundle_macho_header_bytes = 64 * 1024 * 1024
            bundle_macho_items = [macho]
            bundle_macho_count = 1 if macho["Mach-O Format"] != "Unrecognized" else 0
            inspected_macho_bytes = len(macho_prefix)
            bundle_macho_incomplete = macho["Mach-O Encryption"] == "Unknown"
            app_prefix = f"{app_root}/".casefold()
            executable_key = executable_path.casefold()

            for embedded_entry in entries:
                embedded_name = embedded_entry.filename
                if (
                    embedded_entry.is_dir()
                    or embedded_entry.file_size < 4
                    or embedded_name.casefold() == executable_key
                    or not embedded_name.casefold().startswith(app_prefix)
                ):
                    continue
                try:
                    with archive.open(embedded_entry) as embedded_stream:
                        magic = embedded_stream.read(4)
                        if magic not in macho_magic_values:
                            continue
                        if bundle_macho_count >= max_bundle_macho_files:
                            bundle_macho_incomplete = True
                            break
                        remaining_budget = max_bundle_macho_header_bytes - inspected_macho_bytes
                        if remaining_budget <= 4:
                            bundle_macho_incomplete = True
                            break
                        prefix = magic + embedded_stream.read(
                            min(max_macho_header_bytes - 4, remaining_budget - 4)
                        )
                except (OSError, RuntimeError, EOFError, zipfile.BadZipFile, zlib.error):
                    bundle_macho_incomplete = True
                    continue

                inspected_macho_bytes += len(prefix)
                embedded_macho = inspect_macho_header(
                    prefix,
                    total_size=embedded_entry.file_size,
                )
                if embedded_macho["Mach-O Format"] == "Unrecognized":
                    bundle_macho_incomplete = True
                    continue
                bundle_macho_items.append(embedded_macho)
                bundle_macho_count += 1
                if embedded_macho["Mach-O Encryption"] == "Unknown":
                    bundle_macho_incomplete = True

            bundle_encryption_states = [
                item["Mach-O Encryption"] for item in bundle_macho_items
            ]
            if "Encrypted" in bundle_encryption_states:
                bundle_encryption = "Encrypted"
            elif (
                bundle_macho_incomplete
                or not bundle_macho_count
                or any(state == "Unknown" for state in bundle_encryption_states)
            ):
                bundle_encryption = "Unknown"
            elif all(
                state in {
                    "Not encrypted (cryptid=0)",
                    "Not encrypted (all slices cryptid=0)",
                }
                for state in bundle_encryption_states
            ):
                bundle_encryption = (
                    "Not encrypted (all bundle binaries cryptid=0)"
                    if bundle_macho_count > 1
                    else macho["Mach-O Encryption"]
                )
            else:
                bundle_encryption = "Unknown"

            bundle_architectures = sorted({
                architecture
                for item in bundle_macho_items
                if item["Mach-O Architecture"] != "Unknown"
                for architecture in item["Mach-O Architecture"].split(", ")
            })

            signed_resources = any(
                item.startswith(f"{app_root}/_CodeSignature/".casefold()) and not item.endswith("/")
                for item in seen
            )
            if signed_resources and macho["Mach-O Code Signature"] == "Not present":
                macho["Mach-O Code Signature"] = "Signature resources present; executable signature command missing"

            provisioning_path = f"{app_root}/embedded.mobileprovision"
            provisioning_profile = provisioning_path.casefold() in seen

            extension_names = []
            for extension_path in extension_info_paths:
                extension_entry = archive.getinfo(extension_path)
                if extension_entry.file_size > max_info_plist_bytes:
                    continue
                try:
                    extension_info = plistlib.loads(archive.read(extension_entry))
                except (plistlib.InvalidFileException, ValueError, TypeError, zipfile.BadZipFile):
                    continue
                if isinstance(extension_info, dict):
                    extension_names.append(str(
                        extension_info.get("CFBundleDisplayName")
                        or extension_info.get("CFBundleName")
                        or PurePosixPath(extension_path).parent.name
                    )[:120])

            minimum_ios = str(info.get("MinimumOSVersion") or "Not specified")[:50]
            linked_libraries = macho["Mach-O Linked Libraries"]
            linked_paths = [item.strip() for item in linked_libraries.split(",") if item.strip() and linked_libraries != "None"]
            uses_swiftui = any("SwiftUI.framework/SwiftUI" in item for item in linked_paths)
            uses_metal = any(
                "Metal.framework/Metal" in item
                or "MetalKit.framework/MetalKit" in item
                or "MetalPerformanceShaders.framework/" in item
                or item.endswith("/libswiftMetal.dylib")
                for item in linked_paths
            )
            graphics_compatibility = (
                "Experimental: precompiled Metal AIR shaders are translated to WGSL by the browser bridge; full SwiftUI and app-level compatibility remain unverified."
                if uses_swiftui or uses_metal
                else "No direct SwiftUI/Metal linkage detected; app rendering remains unverified."
            )
            metadata = {
                "Bundle Identifier": bundle_id,
                "App Name": str(info.get("CFBundleDisplayName") or info.get("CFBundleName") or app_root.split("/")[-1])[:255],
                "Version": str(info.get("CFBundleShortVersionString") or info.get("CFBundleVersion") or "Unknown")[:100],
                "Build": str(info.get("CFBundleVersion") or "Unknown")[:100],
                "Minimum iOS": minimum_ios,
                "Executable": executable,
                "Architecture": macho["Mach-O Architecture"],
                "Uses SwiftUI": "Yes" if uses_swiftui else "No",
                "Uses Metal": "Yes" if uses_metal else "No",
                "Graphics Compatibility": graphics_compatibility,
                "Mach-O Format": macho["Mach-O Format"],
                "Mach-O iOS Minimum": macho["Mach-O iOS Minimum"],
                "Mach-O SDK": macho["Mach-O SDK"],
                "Linked Libraries": macho["Mach-O Linked Libraries"],
                "Encryption": bundle_encryption,
                "Native Mach-O Binaries": (
                    f"{bundle_macho_count}+" if bundle_macho_incomplete else str(bundle_macho_count)
                ),
                "Native Mach-O Architectures": ", ".join(bundle_architectures) or "Unknown",
                "Code Signature": macho["Mach-O Code Signature"],
                "Provisioning Profile": "Present" if provisioning_profile else "Not embedded",
                "App Extensions": str(len(extension_names)),
                "Extension Names": ", ".join(sorted(extension_names)) if extension_names else "None",
                "Archive": "Valid IPA structure",
                "Runtime": "SiLike local browser runtime (requires local assets)",
                "Execution": "Not verified: a valid IPA archive does not prove that SiLike supports or can launch this app",
            }
            return metadata
    except zipfile.BadZipFile as exc:
        raise HTTPException(status_code=422, detail="Uploaded file is not a valid IPA ZIP archive") from exc
    except OSError as exc:
        raise HTTPException(status_code=422, detail="Could not read the uploaded IPA archive") from exc



def read_deb_metadata(path: Path) -> dict[str, str]:
    try:
        result = subprocess.run(
            ["dpkg-deb", "--field", str(path), *DEB_FIELDS],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail="dpkg-deb is not installed on the API host") from exc
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(status_code=422, detail="Package inspection timed out") from exc

    if result.returncode != 0:
        raise HTTPException(status_code=422, detail="The uploaded file is not a readable Debian package")

    metadata = parse_deb_metadata(result.stdout)
    if not PACKAGE_NAME.fullmatch(metadata.get("Package", "")):
        raise HTTPException(status_code=422, detail="Package metadata is missing or invalid")
    return metadata


@app.post("/api/files/deb")
async def upload_deb(file: UploadFile = File(...)) -> dict[str, Any]:
    filename = Path(file.filename or "package.deb").name
    if Path(filename).suffix.lower() != ".deb":
        raise HTTPException(status_code=415, detail="This version accepts .deb files only")

    file_id = uuid.uuid4().hex
    destination = UPLOAD_DIR / f"{file_id}.deb"
    total = 0
    digest = hashlib.sha256()

    try:
        with destination.open("xb") as output:
            while chunk := await file.read(1024 * 1024):
                total += len(chunk)
                if total > MAX_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail="Package exceeds the upload limit")
                digest.update(chunk)
                output.write(chunk)
    except Exception:
        destination.unlink(missing_ok=True)
        raise
    finally:
        await file.close()

    if total == 0:
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="The uploaded file is empty")

    try:
        metadata = read_deb_metadata(destination)
    except Exception:
        destination.unlink(missing_ok=True)
        raise

    upload_token = secrets.token_urlsafe(32)
    try:
        store_token_digest(UPLOAD_DIR / f"{file_id}.upload-token", upload_token)
    except OSError as exc:
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=503, detail="Could not create upload access token") from exc

    return {
        "id": file_id,
        "upload_token": upload_token,
        "filename": filename,
        "size": total,
        "sha256": digest.hexdigest(),
        "format": "deb",
        "metadata": metadata,
        "execution": {
            "available": runner_is_configured(),
            "mode": "session-capability",
            "desktop_transport": "png-snapshots",
            "reason": None if runner_is_configured() else "The private runner is not configured on this API server.",
        },
    }


@app.get("/api/files/{file_id}/ipa")
async def download_ipa_for_local_runtime(
    file_id: str,
    authorization: str | None = Header(default=None),
) -> FileResponse:
    """Consume the upload capability and stream the staged IPA to the same-origin local runtime."""
    if not FILE_ID.fullmatch(file_id):
        raise HTTPException(status_code=400, detail="Invalid file ID")
    package_path = UPLOAD_DIR / f"{file_id}.ipa"
    token_path = UPLOAD_DIR / f"{file_id}.upload-token"
    supplied = authorization.removeprefix("Bearer ").strip() if authorization else ""
    if not package_path.is_file():
        raise HTTPException(status_code=404, detail="Uploaded IPA not found")
    if not consume_upload_capability(token_path, supplied):
        raise HTTPException(status_code=401, detail="Invalid or expired IPA upload token")
    return FileResponse(
        package_path,
        media_type="application/octet-stream",
        headers={
            "Cache-Control": "no-store, max-age=0",
            "Cross-Origin-Resource-Policy": "same-origin",
            "X-Content-Type-Options": "nosniff",
        },
        background=BackgroundTask(lambda: package_path.unlink(missing_ok=True)),
    )


@app.post("/api/files/ipa")
async def upload_ipa(file: UploadFile = File(...)) -> dict[str, Any]:
    """Store and inspect an IPA; this endpoint deliberately does not execute it."""
    filename = Path(file.filename or "application.ipa").name
    if Path(filename).suffix.lower() != ".ipa":
        raise HTTPException(status_code=415, detail="This endpoint accepts .ipa files only")

    file_id = uuid.uuid4().hex
    destination = UPLOAD_DIR / f"{file_id}.ipa"
    total = 0
    digest = hashlib.sha256()
    try:
        with destination.open("xb") as output:
            while chunk := await file.read(1024 * 1024):
                total += len(chunk)
                if total > MAX_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail="IPA exceeds the upload limit")
                digest.update(chunk)
                output.write(chunk)
    except Exception:
        destination.unlink(missing_ok=True)
        raise
    finally:
        await file.close()

    if total == 0:
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="The uploaded IPA is empty")

    try:
        metadata = inspect_ipa(destination)
    except Exception:
        destination.unlink(missing_ok=True)
        raise

    upload_token = secrets.token_urlsafe(32)
    try:
        store_token_digest(UPLOAD_DIR / f"{file_id}.upload-token", upload_token)
    except OSError as exc:
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=503, detail="Could not create upload access token") from exc

    return {
        "id": file_id,
        "upload_token": upload_token,
        "filename": filename,
        "size": total,
        "sha256": digest.hexdigest(),
        "format": "ipa",
        "metadata": metadata,
        "execution": {
            "available": False,
            "mode": "local-browser-runtime",
            "requires_local_assets": True,
            "reason": "The IPA is validated. Launch still requires the local SiLike assets and browser isolation checks.",
        },
    }



def download_for_local_agent(file_id: str, extension: str, media_type: str, authorization: str | None) -> FileResponse:
    """Consume one upload capability and hand a staged package to a loopback host agent."""
    if not FILE_ID.fullmatch(file_id):
        raise HTTPException(status_code=400, detail="Invalid file ID")
    package_path = UPLOAD_DIR / f"{file_id}.{extension}"
    token_path = UPLOAD_DIR / f"{file_id}.upload-token"
    supplied = authorization.removeprefix("Bearer ").strip() if authorization else ""
    if not package_path.is_file():
        raise HTTPException(status_code=404, detail="Uploaded package not found")
    if not consume_upload_capability(token_path, supplied):
        raise HTTPException(status_code=401, detail="Invalid or expired package upload token")
    return FileResponse(
        package_path,
        media_type=media_type,
        headers={
            "Cache-Control": "no-store, max-age=0",
            "X-Content-Type-Options": "nosniff",
        },
        background=BackgroundTask(lambda: package_path.unlink(missing_ok=True)),
    )


@app.get("/api/files/{file_id}/apk")
async def download_apk_for_local_agent(
    file_id: str,
    authorization: str | None = Header(default=None),
) -> FileResponse:
    return download_for_local_agent(
        file_id, "apk", "application/vnd.android.package-archive", authorization
    )


@app.get("/api/files/{file_id}/dmg")
async def download_dmg_for_local_agent(
    file_id: str,
    authorization: str | None = Header(default=None),
) -> FileResponse:
    return download_for_local_agent(file_id, "dmg", "application/x-apple-diskimage", authorization)


@app.post("/api/files/apk")
async def upload_apk(file: UploadFile = File(...)) -> dict[str, Any]:
    """Store and inspect an APK; this endpoint deliberately does not execute it."""
    filename = Path(file.filename or "application.apk").name
    if Path(filename).suffix.lower() != ".apk":
        raise HTTPException(status_code=415, detail="This endpoint accepts .apk files only")
    file_id = uuid.uuid4().hex
    destination = UPLOAD_DIR / f"{file_id}.apk"
    total = 0
    digest = hashlib.sha256()
    try:
        with destination.open("xb") as output:
            while chunk := await file.read(1024 * 1024):
                total += len(chunk)
                if total > MAX_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail="APK exceeds the upload limit")
                digest.update(chunk)
                output.write(chunk)
    except Exception:
        destination.unlink(missing_ok=True)
        raise
    finally:
        await file.close()
    if total == 0:
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="The uploaded APK is empty")
    try:
        metadata = inspect_apk(destination)
    except Exception:
        destination.unlink(missing_ok=True)
        raise
    upload_token = secrets.token_urlsafe(32)
    try:
        store_token_digest(UPLOAD_DIR / f"{file_id}.upload-token", upload_token)
    except OSError as exc:
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=503, detail="Could not create upload access token") from exc
    return {
        "id": file_id,
        "upload_token": upload_token,
        "filename": filename,
        "size": total,
        "sha256": digest.hexdigest(),
        "format": "apk",
        "metadata": metadata,
        "execution": {
            "available": False,
            "mode": "local-android-host-agent",
            "requires_local_runtime": True,
            "reason": "The APK is validated. Launch requires the Android SDK, configured AVD and local host agent.",
        },
    }


@app.post("/api/files/dmg")
async def upload_dmg(file: UploadFile = File(...)) -> dict[str, Any]:
    """Store and inspect a DMG container without mounting or executing its contents."""
    filename = Path(file.filename or "disk-image.dmg").name
    if Path(filename).suffix.lower() != ".dmg":
        raise HTTPException(status_code=415, detail="This endpoint accepts .dmg files only")
    file_id = uuid.uuid4().hex
    destination = UPLOAD_DIR / f"{file_id}.dmg"
    total = 0
    digest = hashlib.sha256()
    try:
        with destination.open("xb") as output:
            while chunk := await file.read(1024 * 1024):
                total += len(chunk)
                if total > MAX_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail="DMG exceeds the upload limit")
                digest.update(chunk)
                output.write(chunk)
    except Exception:
        destination.unlink(missing_ok=True)
        raise
    finally:
        await file.close()
    if total == 0:
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="The uploaded DMG is empty")
    try:
        metadata = inspect_dmg(destination)
    except Exception:
        destination.unlink(missing_ok=True)
        raise
    upload_token = secrets.token_urlsafe(32)
    try:
        store_token_digest(UPLOAD_DIR / f"{file_id}.upload-token", upload_token)
    except OSError as exc:
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=503, detail="Could not create upload access token") from exc
    return {
        "id": file_id,
        "upload_token": upload_token,
        "filename": filename,
        "size": total,
        "sha256": digest.hexdigest(),
        "format": "dmg",
        "metadata": metadata,
        "execution": {
            "available": False,
            "mode": "local-darling-host-agent",
            "requires_local_runtime": True,
            "reason": "The DMG is validated. Mounting requires Fedora/Linux, Darling and the local host agent.",
        },
    }



@app.post("/api/files/exe")
async def upload_exe(file: UploadFile = File(...)) -> dict[str, Any]:
    filename = Path(file.filename or "program.exe").name
    if Path(filename).suffix.lower() != ".exe":
        raise HTTPException(status_code=415, detail="This endpoint accepts .exe files only")
    file_id = uuid.uuid4().hex
    destination = UPLOAD_DIR / f"{file_id}.exe"
    total = 0
    digest = hashlib.sha256()
    try:
        with destination.open("xb") as output:
            while chunk := await file.read(1024 * 1024):
                total += len(chunk)
                if total > MAX_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail="Executable exceeds the upload limit")
                digest.update(chunk)
                output.write(chunk)
    except Exception:
        destination.unlink(missing_ok=True)
        raise
    finally:
        await file.close()
    if total == 0:
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="The uploaded executable is empty")
    upload_token = secrets.token_urlsafe(32)
    try:
        store_token_digest(UPLOAD_DIR / f"{file_id}.upload-token", upload_token)
    except OSError as exc:
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=503, detail="Could not create upload access token") from exc
    return {
        "id": file_id,
        "upload_token": upload_token,
        "filename": filename,
        "size": total,
        "sha256": digest.hexdigest(),
        "format": "exe",
        "metadata": {"Runtime": "Wine", "Isolation": "Disposable container", "Compatibility": "Partial; not native Windows"},
        "execution": {
            "available": runner_is_configured() and bool(os.getenv("RUNNER_EXE_IMAGE", "runeverything-exe-runner:local")),
            "mode": "wine-compatibility",
            "desktop_transport": "png-snapshots",
            "reason": None if runner_is_configured() else "The private runner is not configured on this API server.",
        },
        "compatibility": "Wine is not Windows. Some Windows programs and installers are incompatible.",
    }

class SessionRequest(BaseModel):
    file_id: str
    format: str = "deb"


class PublicSessionRequest(BaseModel):
    file_id: str
    upload_token: str = Field(min_length=32, max_length=128)
    format: str = "deb"


class LaunchRequest(BaseModel):
    application_id: str = Field(min_length=1, max_length=128)


def store_token_digest(path: Path, token: str) -> None:
    digest = hashlib.sha256(token.encode("utf-8")).hexdigest()
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="ascii") as output:
        output.write(digest)


def token_matches(path: Path, token: str) -> bool:
    try:
        expected = path.read_text(encoding="ascii").strip()
    except OSError:
        return False
    supplied = hashlib.sha256(token.encode("utf-8")).hexdigest()
    return bool(expected) and hmac.compare_digest(expected, supplied)


def consume_upload_capability(path: Path, token: str) -> bool:
    """Atomically consume a one-time upload token, including across API workers."""
    if not token or not token_matches(path, token):
        return False
    try:
        # unlink is the single atomic winner even when two worker processes
        # verified the same digest at nearly the same time.
        path.unlink()
    except FileNotFoundError:
        return False
    except OSError as exc:
        raise HTTPException(status_code=503, detail="Could not consume upload capability") from exc
    return True


def authenticate_session(session_id: str, authorization: str | None) -> None:
    if not FILE_ID.fullmatch(session_id):
        raise HTTPException(status_code=400, detail="Invalid session ID")
    supplied = authorization.removeprefix("Bearer ").strip() if authorization else ""
    if not supplied or not token_matches(UPLOAD_DIR / f"{session_id}.session-token", supplied):
        raise HTTPException(status_code=401, detail="Invalid or expired session token")


def authenticate_internal(authorization: str | None) -> None:
    expected = os.getenv("RUNEVERYTHING_INTERNAL_TOKEN", "")
    supplied = authorization.removeprefix("Bearer ").strip() if authorization else ""
    if not expected or not hmac.compare_digest(supplied, expected):
        raise HTTPException(status_code=401, detail="Invalid internal credentials")


def runner_config() -> tuple[str, str]:
    base_url = os.getenv("RUNEVERYTHING_RUNNER_URL", "").rstrip("/")
    token = os.getenv("RUNEVERYTHING_RUNNER_TOKEN", "")
    if not base_url or not token:
        raise HTTPException(status_code=503, detail="Private runner is not configured")
    return base_url, token


@app.post("/internal/sessions", status_code=201)
async def create_runner_session(
    request: SessionRequest,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    authenticate_internal(authorization)
    if not FILE_ID.fullmatch(request.file_id):
        raise HTTPException(status_code=400, detail="Invalid file ID")
    if request.format not in {"deb", "exe"}:
        raise HTTPException(status_code=415, detail="Unsupported executable format")
    extension = request.format
    package_path = UPLOAD_DIR / f"{request.file_id}.{extension}"
    if not package_path.is_file():
        raise HTTPException(status_code=404, detail="Uploaded file not found")
    base_url, runner_token = runner_config()
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(180.0, connect=5.0)) as client:
            with package_path.open("rb") as package:
                response = await client.post(
                    f"{base_url}/internal/sessions" if request.format == "deb" else f"{base_url}/internal/sessions/exe",
                    headers={"Authorization": f"Bearer {runner_token}"},
                    files={"file": (package_path.name, package, "application/vnd.debian.binary-package" if request.format == "deb" else "application/octet-stream")},
                )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=503, detail="Private runner could not be reached") from exc
    if response.status_code >= 400:
        detail = "Private runner rejected the package"
        try:
            detail = str(response.json().get("detail", detail))[:1000]
        except (ValueError, AttributeError):
            pass
        raise HTTPException(status_code=response.status_code, detail=detail)
    package_path.unlink(missing_ok=True)
    (UPLOAD_DIR / f"{request.file_id}.upload-token").unlink(missing_ok=True)
    return response.json()


@app.get("/internal/sessions/{session_id}")
async def get_runner_session(
    session_id: str,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    authenticate_internal(authorization)
    if not FILE_ID.fullmatch(session_id):
        raise HTTPException(status_code=400, detail="Invalid session ID")
    base_url, runner_token = runner_config()
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(15.0, connect=5.0)) as client:
            response = await client.get(
                f"{base_url}/internal/sessions/{session_id}",
                headers={"Authorization": f"Bearer {runner_token}"},
            )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=503, detail="Private runner could not be reached") from exc
    if response.status_code >= 400:
        raise HTTPException(status_code=response.status_code, detail="Runner session was not found")
    return response.json()


@app.delete("/internal/sessions/{session_id}")
async def delete_runner_session(
    session_id: str,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    authenticate_internal(authorization)
    if not FILE_ID.fullmatch(session_id):
        raise HTTPException(status_code=400, detail="Invalid session ID")
    base_url, runner_token = runner_config()
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(15.0, connect=5.0)) as client:
            response = await client.delete(
                f"{base_url}/internal/sessions/{session_id}",
                headers={"Authorization": f"Bearer {runner_token}"},
            )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=503, detail="Private runner could not be reached") from exc
    if response.status_code >= 400:
        raise HTTPException(status_code=response.status_code, detail="Runner session was not found")
    return response.json()



@app.post("/api/sessions", status_code=201)
async def create_public_session(request: PublicSessionRequest) -> dict[str, Any]:
    if not FILE_ID.fullmatch(request.file_id):
        raise HTTPException(status_code=400, detail="Invalid file ID")
    if request.format not in {"deb", "exe"}:
        raise HTTPException(status_code=415, detail="Unsupported executable format")
    package_path = UPLOAD_DIR / f"{request.file_id}.{request.format}"
    if not package_path.is_file():
        raise HTTPException(status_code=404, detail="Uploaded file not found")
    upload_token_path = UPLOAD_DIR / f"{request.file_id}.upload-token"
    if not consume_upload_capability(upload_token_path, request.upload_token):
        raise HTTPException(status_code=401, detail="Invalid or expired upload token")

    internal_token = os.getenv("RUNEVERYTHING_INTERNAL_TOKEN", "")
    if not internal_token:
        raise HTTPException(status_code=503, detail="Session service is not configured")
    session = await create_runner_session(
        SessionRequest(file_id=request.file_id, format=request.format),
        authorization=f"Bearer {internal_token}",
    )
    session_id = str(session.get("id", ""))
    if not FILE_ID.fullmatch(session_id):
        raise HTTPException(status_code=502, detail="Runner returned an invalid session ID")

    session_token = secrets.token_urlsafe(32)
    token_path = UPLOAD_DIR / f"{session_id}.session-token"
    try:
        store_token_digest(token_path, session_token)
    except OSError as exc:
        try:
            await call_runner("DELETE", f"/internal/sessions/{session_id}")
        except HTTPException:
            pass
        raise HTTPException(status_code=503, detail="Could not create session access token") from exc

    return {**session, "session_token": session_token}


async def call_runner(method: str, path: str, json_data: dict[str, Any] | None = None):
    base_url, runner_token = runner_config()
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(30.0, connect=5.0)) as client:
            response = await client.request(
                method,
                f"{base_url}{path}",
                headers={"Authorization": f"Bearer {runner_token}"},
                json=json_data,
            )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=503, detail="Private runner could not be reached") from exc
    if response.status_code >= 400:
        detail = "Private runner rejected the request"
        try:
            detail = str(response.json().get("detail", detail))[:1000]
        except (ValueError, AttributeError):
            pass
        raise HTTPException(status_code=response.status_code, detail=detail)
    return response



@app.post("/internal/maintenance/cleanup")
async def cleanup_backend_sessions(
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    authenticate_internal(authorization)
    response = await call_runner("POST", "/internal/maintenance/cleanup")
    runner_result = response.json()
    removed_ids = [
        session_id for session_id in runner_result.get("removed", [])
        if FILE_ID.fullmatch(str(session_id))
    ]
    for session_id in removed_ids:
        (UPLOAD_DIR / f"{session_id}.session-token").unlink(missing_ok=True)

    upload_ttl = max(60, int(os.getenv("RUNEVERYTHING_UPLOAD_TTL_SECONDS", "3600")))
    cutoff = time.time() - upload_ttl
    expired_uploads = 0
    for token_path in UPLOAD_DIR.glob("*.upload-token"):
        try:
            if token_path.stat().st_mtime >= cutoff:
                continue
            file_id = token_path.name.removesuffix(".upload-token")
            if FILE_ID.fullmatch(file_id):
                (UPLOAD_DIR / f"{file_id}.deb").unlink(missing_ok=True)
                (UPLOAD_DIR / f"{file_id}.exe").unlink(missing_ok=True)
                (UPLOAD_DIR / f"{file_id}.ipa").unlink(missing_ok=True)
                (UPLOAD_DIR / f"{file_id}.apk").unlink(missing_ok=True)
                (UPLOAD_DIR / f"{file_id}.dmg").unlink(missing_ok=True)
                token_path.unlink(missing_ok=True)
                expired_uploads += 1
        except OSError:
            continue
    return {
        "removed_sessions": removed_ids,
        "removed_session_tokens": len(removed_ids),
        "expired_uploads": expired_uploads,
        "runner": runner_result,
    }


@app.get("/api/sessions/{session_id}/applications")
async def public_applications(
    session_id: str,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    authenticate_session(session_id, authorization)
    response = await call_runner("GET", f"/internal/sessions/{session_id}/applications")
    return response.json()


@app.post("/api/sessions/{session_id}/launch")
async def public_launch(
    session_id: str,
    request: LaunchRequest,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    authenticate_session(session_id, authorization)
    response = await call_runner(
        "POST",
        f"/internal/sessions/{session_id}/launch",
        {"application_id": request.application_id},
    )
    return response.json()


@app.get("/api/sessions/{session_id}/screen")
async def public_screen(
    session_id: str,
    authorization: str | None = Header(default=None),
) -> Response:
    authenticate_session(session_id, authorization)
    response = await call_runner("GET", f"/internal/sessions/{session_id}/screen")
    return Response(
        content=response.content,
        media_type="image/png",
        headers={"Cache-Control": "no-store, max-age=0", "X-Content-Type-Options": "nosniff"},
    )


@app.post("/api/sessions/{session_id}/input/{input_type}")
async def public_input(
    session_id: str,
    input_type: str,
    request: dict[str, Any],
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    authenticate_session(session_id, authorization)
    if input_type not in {"click", "move", "button", "text", "key"}:
        raise HTTPException(status_code=404, detail="Unknown input type")
    response = await call_runner(
        "POST",
        f"/internal/sessions/{session_id}/input/{input_type}",
        request,
    )
    return response.json()


@app.get("/api/sessions/{session_id}")
async def public_session_state(
    session_id: str,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    authenticate_session(session_id, authorization)
    response = await call_runner("GET", f"/internal/sessions/{session_id}")
    return response.json()


@app.delete("/api/sessions/{session_id}")
async def public_stop_session(
    session_id: str,
    authorization: str | None = Header(default=None),
) -> dict[str, str]:
    authenticate_session(session_id, authorization)
    response = await call_runner("DELETE", f"/internal/sessions/{session_id}")
    (UPLOAD_DIR / f"{session_id}.session-token").unlink(missing_ok=True)
    return response.json()


@app.delete("/api/files/{file_id}")
def delete_file(file_id: str) -> dict[str, str]:
    if not FILE_ID.fullmatch(file_id):
        raise HTTPException(status_code=400, detail="Invalid file ID")
    paths = [UPLOAD_DIR / f"{file_id}.deb", UPLOAD_DIR / f"{file_id}.exe", UPLOAD_DIR / f"{file_id}.ipa", UPLOAD_DIR / f"{file_id}.apk", UPLOAD_DIR / f"{file_id}.dmg"]
    path = next((candidate for candidate in paths if candidate.is_file()), None)
    if path is None:
        raise HTTPException(status_code=404, detail="File not found")
    path.unlink()
    (UPLOAD_DIR / f"{file_id}.upload-token").unlink(missing_ok=True)
    return {"status": "deleted"}
