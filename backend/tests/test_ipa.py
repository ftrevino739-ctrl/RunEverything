from __future__ import annotations

import gzip
import hashlib
import json
import os
import plistlib
import stat
import struct
import sys
import zipfile
from io import BytesIO
from pathlib import Path

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app import main
from app.main import inspect_ipa


def write_ipa(path, *, info=None, include_executable=True, executable_data=b"not-executed-test-binary", extra_entries=()):
    app_info = info or {
        "CFBundleIdentifier": "com.example.sample",
        "CFBundleExecutable": "Sample",
        "CFBundleName": "Sample",
        "CFBundleShortVersionString": "1.2.3",
        "CFBundleVersion": "42",
        "MinimumOSVersion": "15.0",
    }
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("Payload/Sample.app/Info.plist", plistlib.dumps(app_info))
        if include_executable:
            archive.writestr("Payload/Sample.app/Sample", executable_data)
        for name, data in extra_entries:
            archive.writestr(name, data)


def test_inspect_ipa_returns_bundle_metadata_without_executing_app(tmp_path):
    path = tmp_path / "sample.ipa"
    write_ipa(path)

    metadata = inspect_ipa(path)

    assert metadata["Bundle Identifier"] == "com.example.sample"
    assert metadata["App Name"] == "Sample"
    assert metadata["Version"] == "1.2.3"
    assert metadata["Build"] == "42"
    assert metadata["Minimum iOS"] == "15.0"
    assert metadata["Archive"] == "Valid IPA structure"
    assert metadata["Runtime"] == "SiLike local browser runtime (requires local assets)"
    assert metadata["Execution"].startswith("Not verified: a valid IPA archive")


def test_inspect_ipa_rejects_non_zip_file(tmp_path):
    path = tmp_path / "broken.ipa"
    path.write_bytes(b"not a zip archive")

    with pytest.raises(HTTPException) as error:
        inspect_ipa(path)

    assert error.value.status_code == 422


def test_inspect_ipa_requires_app_info_plist(tmp_path):
    path = tmp_path / "missing-info.ipa"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("Payload/Sample.app/Sample", b"binary")

    with pytest.raises(HTTPException, match="Info.plist"):
        inspect_ipa(path)


def test_inspect_ipa_requires_executable_inside_app_bundle(tmp_path):
    path = tmp_path / "missing-executable.ipa"
    write_ipa(path, include_executable=False)

    with pytest.raises(HTTPException, match="executable"):
        inspect_ipa(path)


def test_inspect_ipa_rejects_path_traversal(tmp_path):
    path = tmp_path / "traversal.ipa"
    write_ipa(path, extra_entries=[("Payload/../outside.txt", b"")])

    with pytest.raises(HTTPException, match="unsafe archive path"):
        inspect_ipa(path)


def test_inspect_ipa_rejects_symbolic_links(tmp_path):
    path = tmp_path / "symlink.ipa"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("Payload/Sample.app/Info.plist", plistlib.dumps({
            "CFBundleIdentifier": "com.example.sample",
            "CFBundleExecutable": "Sample",
        }))
        link = zipfile.ZipInfo("Payload/Sample.app/Sample")
        link.create_system = 3
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        archive.writestr(link, "outside")

    with pytest.raises(HTTPException, match="symbolic link"):
        inspect_ipa(path)


def test_inspect_ipa_rejects_invalid_bundle_identifier(tmp_path):
    path = tmp_path / "bad-bundle.ipa"
    write_ipa(path, info={
        "CFBundleIdentifier": "../bad",
        "CFBundleExecutable": "Sample",
    })

    with pytest.raises(HTTPException, match="bundle identifier"):
        inspect_ipa(path)


def make_ipa_bytes():
    buffer = BytesIO()
    info = {
        "CFBundleIdentifier": "com.example.upload",
        "CFBundleExecutable": "UploadSample",
        "CFBundleName": "UploadSample",
        "CFBundleShortVersionString": "1.0",
        "CFBundleVersion": "1",
    }
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("Payload/UploadSample.app/Info.plist", plistlib.dumps(info))
        archive.writestr("Payload/UploadSample.app/UploadSample", b"test executable bytes")
    return buffer.getvalue()


def test_ipa_upload_stores_archive_and_returns_one_time_capability(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 1024 * 1024)
    client = TestClient(main.app)

    response = client.post(
        "/api/files/ipa",
        files={"file": ("sample.ipa", make_ipa_bytes(), "application/octet-stream")},
    )

    assert response.status_code == 200
    data = response.json()
    assert data["format"] == "ipa"
    assert data["execution"]["available"] is False
    assert data["execution"]["mode"] == "local-browser-runtime"
    assert data["metadata"]["Runtime"] == "SiLike local browser runtime (requires local assets)"
    assert data["execution"]["requires_local_assets"] is True
    assert "browser isolation checks" in data["execution"]["reason"]
    assert data["metadata"]["Bundle Identifier"] == "com.example.upload"
    assert len(data["sha256"]) == 64
    assert main.token_matches(tmp_path / f'{data["id"]}.upload-token', data["upload_token"])
    stored = tmp_path / f'{data["id"]}.ipa'
    token = tmp_path / f'{data["id"]}.upload-token'
    assert stored.is_file()
    assert token.is_file()

    deleted = client.delete(f'/api/files/{data["id"]}')
    assert deleted.status_code == 200
    assert not stored.exists()
    assert not token.exists()


def test_ipa_upload_rejects_wrong_extension_and_oversized_archive(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 1024)
    client = TestClient(main.app)

    wrong = client.post(
        "/api/files/ipa",
        files={"file": ("sample.zip", make_ipa_bytes(), "application/zip")},
    )
    assert wrong.status_code == 415

    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 8)
    oversized = client.post(
        "/api/files/ipa",
        files={"file": ("large.ipa", b"0123456789", "application/octet-stream")},
    )
    assert oversized.status_code == 413
    assert list(tmp_path.iterdir()) == []


def test_inspect_ipa_rejects_duplicate_normalized_paths(tmp_path):
    path = tmp_path / "duplicate.ipa"
    with zipfile.ZipFile(path, "w") as archive:
        info = plistlib.dumps({
            "CFBundleIdentifier": "com.example.sample",
            "CFBundleExecutable": "Sample",
        })
        archive.writestr("Payload/Sample.app/Info.plist", info)
        archive.writestr("Payload/Sample.app/Info.plist", info)
        archive.writestr("Payload/Sample.app/Sample", b"binary")

    with pytest.raises(HTTPException, match="duplicate archive paths"):
        inspect_ipa(path)


def test_inspect_ipa_rejects_suspicious_compression_ratio(tmp_path):
    path = tmp_path / "compressed-bomb.ipa"
    write_ipa(
        path,
        extra_entries=[("Payload/Sample.app/Resources/repeated.bin", b"0" * (1024 * 1024))],
    )

    with pytest.raises(HTTPException, match="compression ratio"):
        inspect_ipa(path)


def test_local_runtime_health_checks_exact_runtime_and_root_image_payloads(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "SILIKE_ASSETS_DIR", tmp_path)
    for name in ("index.html", "silike.js", "silike.css"):
        (tmp_path / name).write_text("asset", encoding="utf-8")
    (tmp_path / "prepared.json").write_text("not-json", encoding="utf-8")

    client = TestClient(main.app)
    incomplete = client.get("/api/ios/runtime/health")
    assert incomplete.status_code == 200
    assert incomplete.json()["available"] is False
    assert "prepared.json (valid runtime manifest)" in incomplete.json()["missing"]

    runtime_id = "a" * 64
    root_id = "b" * 64
    manifest_id = "c" * 64
    runtime_dir = tmp_path / "runtime" / runtime_id
    root_dir = tmp_path / "root-image"
    runtime_dir.mkdir(parents=True)
    root_dir.mkdir()
    for name in (
        "silike-runtime.js", "silike-runtime.wasm",
        "silike-shaders.js", "silike-shaders.wasm",
        "neo_wgsl.wasm", "bundle_fetch.js", "image_fetch.js",
    ):
        payload = b"\x00asm\x01\x00\x00\x00" if name.endswith(".wasm") else b"runtime"
        (runtime_dir / name).write_bytes(payload)
    decoded_part = b"decoded root image bytes"
    compressed_part = gzip.compress(decoded_part, mtime=0)
    part_id = hashlib.sha256(compressed_part).hexdigest()
    (root_dir / f"{manifest_id}.parts.json").write_text(
        json.dumps({
            "id": root_id,
            "bytes": len(decoded_part),
            "parts": [{
                "sha256": hashlib.sha256(decoded_part).hexdigest(),
                "encodedSha256": part_id,
                "offset": 0,
                "bytes": len(decoded_part),
                "encodedBytes": len(compressed_part),
            }],
        }),
        encoding="utf-8",
    )
    (root_dir / f"{part_id}.part.gz").write_bytes(compressed_part)
    prepared = {
        "runtime": {"id": runtime_id, "base": f"./runtime/{runtime_id}/"},
        "root": {"id": root_id, "bytes": len(decoded_part), "url": f"./root-image/{manifest_id}.parts.json"},
    }
    (tmp_path / "prepared.json").write_text(json.dumps(prepared), encoding="utf-8")

    ready = client.get("/api/ios/runtime/health")
    assert ready.json()["available"] is True
    assert ready.json()["checks"]["runtime_files"] is True
    assert ready.json()["checks"]["root_image_parts"] is True
    assert ready.json()["launch_url"] == "/ios-runtime/"

    oversized_prepared = dict(prepared)
    oversized_prepared["root"] = dict(prepared["root"], bytes=main.MAX_SILIKE_ROOT_BYTES + 1)
    (tmp_path / "prepared.json").write_text(json.dumps(oversized_prepared), encoding="utf-8")
    oversized_root = client.get("/api/ios/runtime/health")
    assert oversized_root.json()["available"] is False
    (tmp_path / "prepared.json").write_text(json.dumps(prepared), encoding="utf-8")

    manifest_path = root_dir / f"{manifest_id}.parts.json"
    valid_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    oversized_part_manifest = dict(valid_manifest)
    oversized_part_manifest["parts"] = [dict(valid_manifest["parts"][0], bytes=len(decoded_part) + 1)]
    manifest_path.write_text(json.dumps(oversized_part_manifest), encoding="utf-8")
    oversized_part = client.get("/api/ios/runtime/health")
    assert oversized_part.json()["available"] is False
    manifest_path.write_text(json.dumps(valid_manifest), encoding="utf-8")

    bad_decoded_hash_manifest = dict(valid_manifest)
    bad_decoded_hash_manifest["parts"] = [
        dict(valid_manifest["parts"][0], sha256="0" * 64)
    ]
    manifest_path.write_text(json.dumps(bad_decoded_hash_manifest), encoding="utf-8")
    bad_decoded_hash = client.get("/api/ios/runtime/health")
    assert bad_decoded_hash.json()["available"] is False
    manifest_path.write_text(json.dumps(valid_manifest), encoding="utf-8")

    (runtime_dir / "silike-runtime.wasm").write_bytes(b"not wasm")
    bad_wasm = client.get("/api/ios/runtime/health")
    assert bad_wasm.json()["available"] is False
    assert any("silike-runtime.wasm" in item for item in bad_wasm.json()["missing"])
    (runtime_dir / "silike-runtime.wasm").write_bytes(b"\x00asm\x01\x00\x00\x00")

    (root_dir / f"{part_id}.part.gz").write_bytes(b"short")
    bad_part = client.get("/api/ios/runtime/health")
    assert bad_part.json()["available"] is False
    assert any("part.gz" in item for item in bad_part.json()["missing"])

    # Change the gzip timestamp while preserving a valid gzip stream and size;
    # the compressed SHA-256 must still reject the altered payload.
    corrupted_part = compressed_part[:4] + bytes([compressed_part[4] ^ 1]) + compressed_part[5:]
    (root_dir / f"{part_id}.part.gz").write_bytes(corrupted_part)
    bad_hash = client.get("/api/ios/runtime/health")
    assert bad_hash.json()["available"] is False
    assert any("part.gz" in item for item in bad_hash.json()["missing"])

    malformed_gzip = b"\x1f\x8b" + b"\x00" * (len(compressed_part) - 2)
    malformed_id = hashlib.sha256(malformed_gzip).hexdigest()
    manifest_path = root_dir / f"{manifest_id}.parts.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["parts"][0]["encodedSha256"] = malformed_id
    manifest["parts"][0]["encodedBytes"] = len(malformed_gzip)
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    (root_dir / f"{part_id}.part.gz").unlink()
    (root_dir / f"{malformed_id}.part.gz").write_bytes(malformed_gzip)
    invalid_gzip = client.get("/api/ios/runtime/health")
    assert invalid_gzip.status_code == 200
    assert invalid_gzip.json()["available"] is False
    assert any("part.gz" in item for item in invalid_gzip.json()["missing"])


def test_local_runtime_index_sets_cross_origin_isolation_headers(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "SILIKE_ASSETS_DIR", tmp_path)
    (tmp_path / "index.html").write_text("<!doctype html><title>SiLike local</title><body></body>", encoding="utf-8")

    client = TestClient(main.app)
    response = client.get("/ios-runtime/")

    assert response.status_code == 200
    assert response.headers["cross-origin-opener-policy"] == "same-origin"
    assert response.headers["cross-origin-embedder-policy"] == "require-corp"
    assert response.headers["cross-origin-resource-policy"] == "same-origin"
    assert "no-store" in response.headers["cache-control"]
    assert '<script src="/ios-runtime-bridge.js"></script>' in response.text

    bridge = client.get("/ios-runtime-bridge.js")
    assert bridge.status_code == 200
    assert "api/files/" in bridge.text
    assert "history.replaceState" in bridge.text
    assert "crossOriginIsolated" in bridge.text
    assert "SharedArrayBuffer" in bridge.text
    assert "silike.samples" in bridge.text
    assert "waitForInstallerCompletion" in bridge.text
    assert "restoreSampleInstallGuard" in bridge.text


def test_local_runtime_asset_resolver_rejects_symlink_escape(tmp_path, monkeypatch):
    root = tmp_path / "assets"
    root.mkdir()
    outside = tmp_path / "outside.txt"
    outside.write_text("not for serving", encoding="utf-8")
    (root / "leak.txt").symlink_to(outside)
    monkeypatch.setattr(main, "SILIKE_ASSETS_DIR", root)

    with pytest.raises(HTTPException, match="not found"):
        main.resolve_silike_asset("leak.txt")


def test_cleanup_removes_expired_ipa_upload_but_keeps_fresh_upload(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 1024 * 1024)
    monkeypatch.setenv("RUNEVERYTHING_UPLOAD_TTL_SECONDS", "60")
    client = TestClient(main.app)

    expired_upload = client.post(
        "/api/files/ipa",
        files={"file": ("expired.ipa", make_ipa_bytes(), "application/octet-stream")},
    )
    fresh_upload = client.post(
        "/api/files/ipa",
        files={"file": ("fresh.ipa", make_ipa_bytes(), "application/octet-stream")},
    )
    assert expired_upload.status_code == fresh_upload.status_code == 200
    expired = expired_upload.json()
    fresh = fresh_upload.json()
    expired_package = tmp_path / f'{expired["id"]}.ipa'
    expired_token = tmp_path / f'{expired["id"]}.upload-token'
    fresh_package = tmp_path / f'{fresh["id"]}.ipa'
    fresh_token = tmp_path / f'{fresh["id"]}.upload-token'

    fixed_now = max(expired_token.stat().st_mtime, fresh_token.stat().st_mtime) + 120
    os.utime(expired_token, (fixed_now - 120, fixed_now - 120))
    os.utime(fresh_token, (fixed_now, fixed_now))
    monkeypatch.setattr(main.time, "time", lambda: fixed_now)
    monkeypatch.setattr(main, "authenticate_internal", lambda authorization: None)

    async def fake_call_runner(method, path):
        class RunnerResponse:
            @staticmethod
            def json():
                return {"removed": []}
        return RunnerResponse()

    monkeypatch.setattr(main, "call_runner", fake_call_runner)
    response = client.post(
        "/internal/maintenance/cleanup",
        headers={"Authorization": "Bearer test-internal"},
    )

    assert response.status_code == 200
    assert response.json()["expired_uploads"] == 1
    assert not expired_package.exists()
    assert not expired_token.exists()
    assert fresh_package.is_file()
    assert fresh_token.is_file()


def test_ipa_download_consumes_capability_and_removes_staged_file(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 1024 * 1024)
    client = TestClient(main.app)
    ipa_bytes = make_ipa_bytes()
    upload = client.post(
        "/api/files/ipa",
        files={"file": ("transfer.ipa", ipa_bytes, "application/octet-stream")},
    )
    assert upload.status_code == 200
    data = upload.json()
    package = tmp_path / f'{data["id"]}.ipa'
    token = tmp_path / f'{data["id"]}.upload-token'
    assert package.exists() and token.exists()

    response = client.get(
        f'/api/files/{data["id"]}/ipa',
        headers={"Authorization": f'Bearer {data["upload_token"]}'},
    )

    assert response.status_code == 200
    assert response.content == ipa_bytes
    assert not package.exists()
    assert not token.exists()
    replay = client.get(
        f'/api/files/{data["id"]}/ipa',
        headers={"Authorization": f'Bearer {data["upload_token"]}'},
    )
    assert replay.status_code == 404


def test_ipa_cleanup_removes_expired_upload_but_keeps_fresh_upload(tmp_path, monkeypatch):
    import os
    import time

    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setenv("RUNEVERYTHING_UPLOAD_TTL_SECONDS", "60")
    monkeypatch.setattr(main, "authenticate_internal", lambda authorization: None)

    async def fake_call_runner(method, path, json_data=None):
        assert method == "POST"
        assert path == "/internal/maintenance/cleanup"

        class RunnerResponse:
            @staticmethod
            def json():
                return {"removed": []}

        return RunnerResponse()

    monkeypatch.setattr(main, "call_runner", fake_call_runner)

    expired_id = "a" * 32
    fresh_id = "b" * 32
    expired_ipa = tmp_path / f"{expired_id}.ipa"
    expired_token = tmp_path / f"{expired_id}.upload-token"
    fresh_ipa = tmp_path / f"{fresh_id}.ipa"
    fresh_token = tmp_path / f"{fresh_id}.upload-token"
    expired_ipa.write_bytes(b"expired-ipa")
    expired_token.write_text("expired-capability-digest", encoding="ascii")
    fresh_ipa.write_bytes(b"fresh-ipa")
    fresh_token.write_text("fresh-capability-digest", encoding="ascii")
    old_time = time.time() - 120
    os.utime(expired_token, (old_time, old_time))

    response = TestClient(main.app).post(
        "/internal/maintenance/cleanup",
        headers={"Authorization": "Bearer test-internal-token"},
    )

    assert response.status_code == 200
    assert response.json()["expired_uploads"] == 1
    assert not expired_ipa.exists()
    assert not expired_token.exists()
    assert fresh_ipa.is_file()
    assert fresh_token.is_file()


def make_macho_arm64(*, cryptid=0, signed=False, linked_libraries=()):
    commands = [
        struct.pack("<IIIIII", 0x2C, 24, 4096, 1024, cryptid, 0),
        struct.pack("<IIIIII", 0x32, 24, 2, 0x00110400, 0x001B0100, 0),
    ]
    for library in linked_libraries:
        raw_name = library.encode("utf-8") + bytes((0,))
        command_size = (24 + len(raw_name) + 7) & ~7
        raw_name += bytes(command_size - 24 - len(raw_name))
        commands.append(struct.pack("<IIIIII", 0x0C, command_size, 24, 0, 0, 0) + raw_name)
    if signed:
        commands.append(struct.pack("<IIII", 0x1D, 16, 8192, 128))
    payload = b"".join(commands)
    header = __import__("struct").pack(
        "<IiiIIIII", 0xFEEDFACF, 0x0100000C, 0, 2, len(commands), len(payload), 0, 0
    )
    return header + payload + b"\x00" * 256


def test_inspect_ipa_reports_arm64_encryption_signature_and_extensions(tmp_path):
    path = tmp_path / "stikdebug-like.ipa"
    extension_info = {
        "CFBundleIdentifier": "com.example.sample.widget",
        "CFBundleName": "SampleWidget",
    }
    write_ipa(
        path,
        executable_data=make_macho_arm64(
            cryptid=0,
            signed=False,
            linked_libraries=(
                "/System/Library/Frameworks/SwiftUI.framework/SwiftUI",
                "/System/Library/Frameworks/Metal.framework/Metal",
                "/usr/lib/libswiftMetal.dylib",
            ),
        ),
        extra_entries=[
            ("Payload/Sample.app/PlugIns/SampleWidget.appex/Info.plist", plistlib.dumps(extension_info)),
            ("Payload/Sample.app/PlugIns/SampleWidget.appex/SampleWidget", make_macho_arm64()),
        ],
    )

    metadata = inspect_ipa(path)

    assert metadata["Architecture"] == "ARM64"
    assert metadata["Mach-O Format"] == "64-bit Mach-O"
    assert metadata["Mach-O iOS Minimum"] == "17.4.0"
    assert metadata["Mach-O SDK"] == "27.1.0"
    assert metadata["Encryption"] == "Not encrypted (cryptid=0)"
    assert metadata["Code Signature"] == "Not present"
    assert metadata["Provisioning Profile"] == "Not embedded"
    assert metadata["App Extensions"] == "1"
    assert metadata["Extension Names"] == "SampleWidget"
    assert metadata["Uses SwiftUI"] == "Yes"
    assert metadata["Uses Metal"] == "Yes"
    assert "SwiftUI.framework/SwiftUI" in metadata["Linked Libraries"]
    assert "Metal.framework/Metal" in metadata["Linked Libraries"]
    assert "precompiled Metal AIR shaders are translated to WGSL" in metadata["Graphics Compatibility"]
    assert "full SwiftUI and app-level compatibility remain unverified" in metadata["Graphics Compatibility"]
    assert metadata["Execution"].startswith("Not verified:")


def test_inspect_ipa_detects_encryption_and_macho_code_signature(tmp_path):
    path = tmp_path / "signed-encrypted.ipa"
    write_ipa(
        path,
        executable_data=make_macho_arm64(cryptid=1, signed=True),
        extra_entries=[("Payload/Sample.app/embedded.mobileprovision", b"profile-placeholder")],
    )

    metadata = inspect_ipa(path)

    assert metadata["Encryption"] == "Encrypted"
    assert metadata["Code Signature"] == "Present (LC_CODE_SIGNATURE)"
    assert metadata["Provisioning Profile"] == "Present"




def test_local_runtime_index_injects_bridge_when_html_has_no_body_close(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "SILIKE_ASSETS_DIR", tmp_path)
    (tmp_path / "index.html").write_text("<!doctype html><html><head></head><body><main>runtime</main></html>", encoding="utf-8")

    response = TestClient(main.app).get("/ios-runtime/")

    assert response.status_code == 200
    assert response.text.count('<script src="/ios-runtime-bridge.js"></script>') == 1
    assert response.text.index('<script src="/ios-runtime-bridge.js"></script>') < response.text.lower().index("</html>")

def test_local_runtime_worker_scripts_inherit_cross_origin_isolation_headers(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "SILIKE_ASSETS_DIR", tmp_path)
    (tmp_path / "resume_image.js").write_text("self.onmessage = () => {};", encoding="utf-8")
    (tmp_path / "styles.css").write_text("body { margin: 0; }", encoding="utf-8")

    client = TestClient(main.app)
    worker = client.get("/ios-runtime/resume_image.js")
    stylesheet = client.get("/ios-runtime/styles.css")

    assert worker.status_code == 200
    assert worker.headers["cross-origin-resource-policy"] == "same-origin"
    assert worker.headers["cross-origin-embedder-policy"] == "require-corp"
    assert worker.headers["x-content-type-options"] == "nosniff"
    assert stylesheet.status_code == 200
    assert "cross-origin-embedder-policy" not in stylesheet.headers

def test_ipa_download_rejects_wrong_token_without_consuming_valid_capability(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 1024 * 1024)
    client = TestClient(main.app)
    ipa_bytes = make_ipa_bytes()
    upload = client.post(
        "/api/files/ipa",
        files={"file": ("protected.ipa", ipa_bytes, "application/octet-stream")},
    )
    assert upload.status_code == 200
    data = upload.json()
    package = tmp_path / f'{data["id"]}.ipa'
    token = tmp_path / f'{data["id"]}.upload-token'
    second_upload = client.post(
        "/api/files/ipa",
        files={"file": ("another.ipa", make_ipa_bytes(), "application/octet-stream")},
    )
    assert second_upload.status_code == 200
    other = second_upload.json()
    other_package = tmp_path / f'{other["id"]}.ipa'
    other_token = tmp_path / f'{other["id"]}.upload-token'

    cross_upload = client.get(
        f'/api/files/{data["id"]}/ipa',
        headers={"Authorization": f'Bearer {other["upload_token"]}'},
    )
    assert cross_upload.status_code == 401
    assert package.is_file() and token.is_file()
    assert other_package.is_file() and other_token.is_file()

    rejected = client.get(
        f'/api/files/{data["id"]}/ipa',
        headers={"Authorization": "Bearer " + "x" * 48},
    )

    assert rejected.status_code == 401
    assert package.is_file()
    assert token.is_file()

    accepted = client.get(
        f'/api/files/{data["id"]}/ipa',
        headers={"Authorization": f'Bearer {data["upload_token"]}'},
    )

    assert accepted.status_code == 200
    assert accepted.content == ipa_bytes
    assert not package.exists()
    assert not token.exists()
