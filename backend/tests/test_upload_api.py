"""HTTP-level tests for upload validation, storage and cleanup."""

import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from fastapi.testclient import TestClient

from app import main


def make_client(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 1024)
    return TestClient(main.app)


def test_upload_deb_stores_file_and_returns_inspection_metadata(tmp_path, monkeypatch):
    client = make_client(tmp_path, monkeypatch)
    monkeypatch.setattr(
        main,
        "read_deb_metadata",
        lambda path: {"Package": "sample-app", "Version": "1.0"},
    )

    response = client.post(
        "/api/files/deb",
        files={"file": ("sample-app.deb", b"not-a-real-deb-for-this-mocked-test", "application/vnd.debian.binary-package")},
    )

    assert response.status_code == 200
    data = response.json()
    assert data["filename"] == "sample-app.deb"
    assert data["format"] == "deb"
    assert data["metadata"]["Package"] == "sample-app"
    assert data["execution"]["available"] is False
    assert len(data["sha256"]) == 64
    assert len(data["upload_token"]) >= 40
    token_path = tmp_path / f'{data["id"]}.upload-token'
    assert main.token_matches(token_path, data["upload_token"])
    assert token_path.stat().st_mode & 0o777 == 0o600
    stored = tmp_path / f'{data["id"]}.deb'
    assert stored.is_file()
    assert stored.read_bytes() == b"not-a-real-deb-for-this-mocked-test"


def test_upload_rejects_non_deb_extension(tmp_path, monkeypatch):
    client = make_client(tmp_path, monkeypatch)

    response = client.post(
        "/api/files/deb",
        files={"file": ("payload.exe", b"payload", "application/octet-stream")},
    )

    assert response.status_code == 415
    assert list(tmp_path.iterdir()) == []


def test_upload_rejects_empty_file(tmp_path, monkeypatch):
    client = make_client(tmp_path, monkeypatch)

    response = client.post(
        "/api/files/deb",
        files={"file": ("empty.deb", b"", "application/vnd.debian.binary-package")},
    )

    assert response.status_code == 400
    assert list(tmp_path.iterdir()) == []


def test_upload_enforces_size_limit_and_removes_partial_file(tmp_path, monkeypatch):
    client = make_client(tmp_path, monkeypatch)
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 3)

    response = client.post(
        "/api/files/deb",
        files={"file": ("large.deb", b"four", "application/vnd.debian.binary-package")},
    )

    assert response.status_code == 413
    assert list(tmp_path.iterdir()) == []


def test_delete_removes_uploaded_package(tmp_path, monkeypatch):
    client = make_client(tmp_path, monkeypatch)
    monkeypatch.setattr(main, "read_deb_metadata", lambda path: {"Package": "sample-app"})

    upload = client.post(
        "/api/files/deb",
        files={"file": ("sample.deb", b"package-data", "application/vnd.debian.binary-package")},
    )
    assert upload.status_code == 200
    file_id = upload.json()["id"]
    assert (tmp_path / f"{file_id}.deb").exists()

    deleted = client.delete(f"/api/files/{file_id}")

    assert deleted.status_code == 200
    assert deleted.json() == {"status": "deleted"}
    assert not (tmp_path / f"{file_id}.deb").exists()
    assert not (tmp_path / f"{file_id}.upload-token").exists()


def test_delete_rejects_malformed_file_id(tmp_path, monkeypatch):
    client = make_client(tmp_path, monkeypatch)

    response = client.delete("/api/files/not-a-valid-id")

    assert response.status_code == 400

def test_upload_exe_stores_binary_and_returns_wine_runtime_metadata(tmp_path, monkeypatch):
    client = make_client(tmp_path, monkeypatch)
    response = client.post(
        "/api/files/exe",
        files={"file": ("sample.exe", b"MZ" + b"\x00" * 128, "application/octet-stream")},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["format"] == "exe"
    assert data["metadata"]["Runtime"] == "Wine"
    assert data["compatibility"].startswith("Wine is not Windows")
    assert len(data["sha256"]) == 64
    assert main.token_matches(tmp_path / f'{data["id"]}.upload-token', data["upload_token"])
    assert (tmp_path / f'{data["id"]}.exe').read_bytes() == b"MZ" + b"\x00" * 128


def test_upload_exe_rejects_other_extensions_and_empty_files(tmp_path, monkeypatch):
    client = make_client(tmp_path, monkeypatch)
    wrong = client.post("/api/files/exe", files={"file": ("sample.msi", b"data")})
    empty = client.post("/api/files/exe", files={"file": ("empty.exe", b"")})
    assert wrong.status_code == 415
    assert empty.status_code == 400
    assert list(tmp_path.iterdir()) == []

