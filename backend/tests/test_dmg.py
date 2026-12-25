from __future__ import annotations

import plistlib
import struct
import sys
from pathlib import Path

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app import main
from app.dmg import inspect_dmg


def make_dmg(path: Path, *, plist_override=None, footer_override=None) -> None:
    xml = plistlib.dumps(
        plist_override if plist_override is not None else {
            "resource-fork": {
                "blkx": [
                    {"Name": "Apple_HFS", "CFName": "Apple_HFS", "Data": b"block-map"}
                ]
            }
        },
        fmt=plistlib.FMT_XML,
    )
    data = b"\x00" * 128
    xml_offset = len(data)
    footer = bytearray(512)
    footer[0:4] = b"koly"
    struct.pack_into(">III", footer, 4, 4, 512, 1)
    struct.pack_into(">QQ", footer, 24, 0, len(data))
    struct.pack_into(">II", footer, 56, 1, 1)
    struct.pack_into(">QQ", footer, 216, xml_offset, len(xml))
    struct.pack_into(">I", footer, 488, 1)
    struct.pack_into(">Q", footer, 492, 2048)
    if footer_override:
        for offset, fmt, value in footer_override:
            struct.pack_into(fmt, footer, offset, value)
    path.write_bytes(data + xml + (bytes(footer)))


def test_inspect_dmg_reads_udif_footer_and_plist_without_mounting(tmp_path):
    path = tmp_path / "sample.dmg"
    make_dmg(path)

    metadata = inspect_dmg(path)

    assert metadata["Container"] == "Apple UDIF disk image"
    assert metadata["UDIF Version"] == "4"
    assert metadata["Image Variant"] == "device-image"
    assert metadata["Logical Size"] == str(2048 * 512) + " bytes"
    assert metadata["Partitions"] == "1"
    assert "Apple_HFS" in metadata["Partition Names"]
    assert metadata["Block Map"] == "Present"
    assert metadata["Runtime"] == "Local Darling host agent (Fedora/Linux)"
    assert metadata["Execution"].startswith("Read-only mount")


def test_inspect_dmg_rejects_non_udif_file(tmp_path):
    path = tmp_path / "not-a-dmg.dmg"
    path.write_bytes(b"not a disk image" + bytes(512))

    with pytest.raises(HTTPException) as error:
        inspect_dmg(path)

    assert error.value.status_code == 415


def test_inspect_dmg_rejects_invalid_trailer_bounds(tmp_path):
    path = tmp_path / "bounds.dmg"
    make_dmg(path, footer_override=[(24, ">Q", 10_000_000)])

    with pytest.raises(HTTPException, match="data-fork bounds"):
        inspect_dmg(path)


def test_inspect_dmg_rejects_multisegment_images(tmp_path):
    path = tmp_path / "segments.dmg"
    make_dmg(path, footer_override=[(60, ">I", 2)])

    with pytest.raises(HTTPException, match="Multi-segment"):
        inspect_dmg(path)


def test_inspect_dmg_rejects_invalid_property_list(tmp_path):
    path = tmp_path / "plist.dmg"
    # Construct a valid trailer but make the XML bytes invalid.
    data = b"\x00" * 64
    footer = bytearray(512)
    footer[:4] = b"koly"
    struct.pack_into(">III", footer, 4, 4, 512, 1)
    struct.pack_into(">QQ", footer, 24, 0, len(data))
    struct.pack_into(">II", footer, 56, 1, 1)
    struct.pack_into(">QQ", footer, 216, len(data), 8)
    struct.pack_into(">I", footer, 488, 1)
    struct.pack_into(">Q", footer, 492, 1)
    path.write_bytes(data + b"not-plist"[:8] + bytes(footer))

    with pytest.raises(HTTPException, match="invalid property-list"):
        inspect_dmg(path)


def test_inspect_dmg_rejects_missing_block_map(tmp_path):
    path = tmp_path / "no-block-map.dmg"
    make_dmg(path, plist_override={"resource-fork": {"blkx": []}})

    with pytest.raises(HTTPException, match="block map"):
        inspect_dmg(path)


def test_dmg_upload_stores_and_deletes_file(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 1024 * 1024)
    path = tmp_path / "source.dmg"
    make_dmg(path)
    payload = path.read_bytes()
    client = TestClient(main.app)

    response = client.post(
        "/api/files/dmg",
        files={"file": ("sample.dmg", payload, "application/x-apple-diskimage")},
    )

    assert response.status_code == 200
    data = response.json()
    assert data["format"] == "dmg"
    assert data["execution"]["available"] is False
    assert data["execution"]["mode"] == "local-darling-host-agent"
    assert data["execution"]["requires_local_runtime"] is True
    assert data["metadata"]["Runtime"] == "Local Darling host agent (Fedora/Linux)"
    assert data["metadata"]["Container"] == "Apple UDIF disk image"
    assert len(data["sha256"]) == 64
    assert main.token_matches(tmp_path / f'{data["id"]}.upload-token', data["upload_token"])
    stored = tmp_path / f'{data["id"]}.dmg'
    assert stored.read_bytes() == payload

    deleted = client.delete(f'/api/files/{data["id"]}')
    assert deleted.status_code == 200
    assert not stored.exists()
    assert not (tmp_path / f'{data["id"]}.upload-token').exists()



def test_dmg_download_consumes_one_time_capability_for_local_agent(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 1024 * 1024)
    source = tmp_path / "source.dmg"
    make_dmg(source)
    payload = source.read_bytes()
    client = TestClient(main.app)
    upload = client.post(
        "/api/files/dmg",
        files={"file": ("sample.dmg", payload, "application/x-apple-diskimage")},
    )
    assert upload.status_code == 200
    data = upload.json()

    response = client.get(
        f'/api/files/{data["id"]}/dmg',
        headers={"Authorization": f'Bearer {data["upload_token"]}'},
    )
    assert response.status_code == 200
    assert response.content == payload
    assert not (tmp_path / f'{data["id"]}.dmg').exists()
    assert not (tmp_path / f'{data["id"]}.upload-token').exists()

    replay = client.get(
        f'/api/files/{data["id"]}/dmg',
        headers={"Authorization": f'Bearer {data["upload_token"]}'},
    )
    assert replay.status_code == 404


def test_dmg_upload_rejects_wrong_extension_and_oversized_image(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 1024)
    client = TestClient(main.app)

    wrong = client.post("/api/files/dmg", files={"file": ("app.zip", b"not a dmg")})
    assert wrong.status_code == 415

    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 4)
    oversized = client.post("/api/files/dmg", files={"file": ("large.dmg", b"12345")})
    assert oversized.status_code == 413
    assert list(tmp_path.iterdir()) == []
