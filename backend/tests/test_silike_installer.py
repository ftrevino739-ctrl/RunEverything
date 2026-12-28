from __future__ import annotations

import gzip
import hashlib
import importlib.util
import json
import stat
import sys
import zipfile
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "install-silike-runtime.py"
spec = importlib.util.spec_from_file_location("silike_runtime_installer", SCRIPT)
installer = importlib.util.module_from_spec(spec)
assert spec and spec.loader
sys.modules[spec.name] = installer
spec.loader.exec_module(installer)


def make_bridge_assets(root: Path) -> None:
    (root / "metal2vulkan_bridge.js").write_text(
        "export function inspect_metallib() {}\\nexport function compile_metallib_function() {}\\n",
        encoding="utf-8",
    )
    (root / "metal2vulkan_bridge_bg.wasm").write_bytes(b"\\x00asm\\x01\\x00\\x00\\x00")


def make_assets(root: Path) -> Path:
    for name in installer.REQUIRED_FILES:
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text("asset", encoding="utf-8")

    runtime_id = "b" * 64
    runtime_dir = root / "runtime" / runtime_id
    runtime_dir.mkdir(parents=True)
    for name in installer.RUNTIME_FILES:
        data = b"\x00asm\x01\x00\x00\x00" if name.endswith(".wasm") else b"runtime-asset"
        (runtime_dir / name).write_bytes(data)

    root_id = "a" * 64
    manifest_id = "c" * 64
    root_dir = root / "root-image"
    root_dir.mkdir()
    parts = []
    offset = 0
    for index in range(installer.EXPECTED_ROOT_PARTS):
        decoded = f"part-{index}".encode()
        encoded = gzip.compress(decoded, mtime=0)
        digest = hashlib.sha256(encoded).hexdigest()
        (root_dir / f"{digest}.part.gz").write_bytes(encoded)
        parts.append({
            "sha256": hashlib.sha256(decoded).hexdigest(),
            "encodedSha256": digest,
            "offset": offset,
            "bytes": len(decoded),
            "encodedBytes": len(encoded),
        })
        offset += len(decoded)
    (root_dir / f"{manifest_id}.parts.json").write_text(
        json.dumps({"id": root_id, "bytes": offset, "parts": parts}),
        encoding="utf-8",
    )
    (root / "prepared.json").write_text(json.dumps({
        "runtime": {"id": runtime_id, "base": f"./runtime/{runtime_id}/"},
        "root": {"id": root_id, "bytes": offset, "url": f"./root-image/{manifest_id}.parts.json"},
    }), encoding="utf-8")
    make_bridge_assets(root)
    return root


def make_archive(source: Path, archive_path: Path) -> None:
    with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for path in source.rglob("*"):
            if path.is_file() and path.name not in installer.BRIDGE_ASSETS:
                archive.write(path, installer.ARCHIVE_PREFIX + path.relative_to(source).as_posix())


def test_silike_installer_validates_wasm_and_every_root_image_part(tmp_path):
    assets = make_assets(tmp_path / "assets")
    result = installer.validate_assets(assets)
    assert result["root_parts"] == installer.EXPECTED_ROOT_PARTS
    assert result["root_bytes"] > 0

    manifest_path = next((assets / "root-image").glob("*.parts.json"))
    valid_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    bad_decoded_hash = dict(valid_manifest)
    bad_decoded_hash["parts"] = [dict(valid_manifest["parts"][0], sha256="0" * 64), *valid_manifest["parts"][1:]]
    manifest_path.write_text(json.dumps(bad_decoded_hash), encoding="utf-8")
    with pytest.raises(ValueError, match="decoded size or SHA-256"):
        installer.validate_assets(assets)
    manifest_path.write_text(json.dumps(valid_manifest), encoding="utf-8")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["parts"][0]["bytes"] = result["root_bytes"] + 1
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    with pytest.raises(ValueError, match="invalid bounds"):
        installer.validate_assets(assets)
    make_assets_again = make_assets(tmp_path / "fresh-assets")
    assets = make_assets_again
    manifest_path = next((assets / "root-image").glob("*.parts.json"))
    part_path = next((assets / "root-image").glob("*.part.gz"))
    part_path.write_bytes(b"corrupt")
    with pytest.raises(ValueError, match="wrong-sized|SHA-256"):
        installer.validate_assets(assets)


def test_silike_installer_extracts_only_the_pinned_asset_tree(tmp_path):
    assets = make_assets(tmp_path / "assets")
    archive_path = tmp_path / "upstream.zip"
    make_archive(assets, archive_path)
    extracted = tmp_path / "extracted"
    extracted.mkdir()

    count = installer.extract_pinned_assets(archive_path, extracted)
    make_bridge_assets(extracted)
    result = installer.validate_assets(extracted)
    assert count >= 50
    assert result["root_parts"] == installer.EXPECTED_ROOT_PARTS


def test_silike_installer_rejects_archive_traversal_and_symlinks(tmp_path):
    archive_path = tmp_path / "unsafe.zip"
    with zipfile.ZipFile(archive_path, "w") as archive:
        archive.writestr(installer.ARCHIVE_PREFIX + "../outside.txt", "escape")
    with pytest.raises(ValueError, match="unsafe path"):
        installer.extract_pinned_assets(archive_path, tmp_path / "traversal")

    with zipfile.ZipFile(archive_path, "w") as archive:
        link = zipfile.ZipInfo(installer.ARCHIVE_PREFIX + "link")
        link.create_system = 3
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        archive.writestr(link, "outside")
    with pytest.raises(ValueError, match="symbolic link"):
        installer.extract_pinned_assets(archive_path, tmp_path / "symlink")
