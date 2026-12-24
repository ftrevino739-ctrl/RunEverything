"""Tests for the authenticated API-to-runner service bridge."""

import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from fastapi.testclient import TestClient

from app import main


class FakeResponse:
    status_code = 201

    def json(self):
        return {"id": "a" * 32, "status": "installed"}


class FakeAsyncClient:
    last_request = None

    def __init__(self, timeout=None):
        self.timeout = timeout

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return None

    async def get(self, url, headers=None):
        FakeAsyncClient.last_request = {"method": "GET", "url": url, "headers": headers}
        return FakeResponse()

    async def delete(self, url, headers=None):
        FakeAsyncClient.last_request = {"method": "DELETE", "url": url, "headers": headers}
        return FakeResponse()

    async def post(self, url, headers=None, files=None):
        name, stream, mime = files["file"]
        FakeAsyncClient.last_request = {
            "url": url,
            "headers": headers,
            "filename": name,
            "payload": stream.read(),
            "mime": mime,
        }
        return FakeResponse()


def test_internal_runner_proxy_forwards_package_and_removes_staging_file(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setenv("RUNEVERYTHING_INTERNAL_TOKEN", "api-secret")
    monkeypatch.setenv("RUNEVERYTHING_RUNNER_URL", "http://runner.internal:8000/")
    monkeypatch.setenv("RUNEVERYTHING_RUNNER_TOKEN", "runner-secret")
    monkeypatch.setattr(main.httpx, "AsyncClient", FakeAsyncClient)
    file_id = "b" * 32
    package = tmp_path / f"{file_id}.deb"
    package.write_bytes(b"test-deb-content")

    response = TestClient(main.app).post(
        "/internal/sessions",
        headers={"Authorization": "Bearer api-secret"},
        json={"file_id": file_id},
    )

    assert response.status_code == 201
    assert response.json()["id"] == "a" * 32
    assert FakeAsyncClient.last_request == {
        "url": "http://runner.internal:8000/internal/sessions",
        "headers": {"Authorization": "Bearer runner-secret"},
        "filename": f"{file_id}.deb",
        "payload": b"test-deb-content",
        "mime": "application/vnd.debian.binary-package",
    }
    assert not package.exists()


def test_internal_runner_proxy_rejects_missing_token(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setenv("RUNEVERYTHING_INTERNAL_TOKEN", "api-secret")

    response = TestClient(main.app).post(
        "/internal/sessions",
        json={"file_id": "b" * 32},
    )

    assert response.status_code == 401


def test_internal_runner_proxy_rejects_invalid_file_id(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setenv("RUNEVERYTHING_INTERNAL_TOKEN", "api-secret")

    response = TestClient(main.app).post(
        "/internal/sessions",
        headers={"Authorization": "Bearer api-secret"},
        json={"file_id": "../../etc/passwd"},
    )

    assert response.status_code == 400


def test_internal_runner_proxy_forwards_session_query_and_stop(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setenv("RUNEVERYTHING_INTERNAL_TOKEN", "api-secret")
    monkeypatch.setenv("RUNEVERYTHING_RUNNER_URL", "http://runner.internal:8000")
    monkeypatch.setenv("RUNEVERYTHING_RUNNER_TOKEN", "runner-secret")
    monkeypatch.setattr(main.httpx, "AsyncClient", FakeAsyncClient)
    session_id = "c" * 32
    client = TestClient(main.app)
    headers = {"Authorization": "Bearer api-secret"}

    state = client.get(f"/internal/sessions/{session_id}", headers=headers)
    assert state.status_code == 200
    assert FakeAsyncClient.last_request == {
        "method": "GET",
        "url": f"http://runner.internal:8000/internal/sessions/{session_id}",
        "headers": {"Authorization": "Bearer runner-secret"},
    }

    stopped = client.delete(f"/internal/sessions/{session_id}", headers=headers)
    assert stopped.status_code == 200
    assert FakeAsyncClient.last_request == {
        "method": "DELETE",
        "url": f"http://runner.internal:8000/internal/sessions/{session_id}",
        "headers": {"Authorization": "Bearer runner-secret"},
    }
