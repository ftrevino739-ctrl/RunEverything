"""Capability-token tests for the public desktop session gateway."""

import sys
from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app import main


def test_upload_capability_creates_session_scoped_token(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    file_id = "a" * 32
    upload_token = "upload-capability-token-which-is-long-enough"
    package = tmp_path / f"{file_id}.deb"
    package.write_bytes(b"deb-package")

    main.store_token_digest(tmp_path / f"{file_id}.upload-token", upload_token)

    async def fake_create(request, authorization=None):
        assert request.file_id == file_id
        assert authorization == "Bearer api-internal"
        (tmp_path / f"{file_id}.upload-token").unlink(missing_ok=True)
        package.unlink(missing_ok=True)
        return {"id": "b" * 32, "status": "ready"}

    monkeypatch.setenv("RUNEVERYTHING_INTERNAL_TOKEN", "api-internal")
    monkeypatch.setattr(main, "create_runner_session", fake_create)

    response = TestClient(main.app).post(
        "/api/sessions",
        json={"file_id": file_id, "upload_token": upload_token},
    )

    assert response.status_code == 201
    data = response.json()
    assert data["id"] == "b" * 32
    assert len(data["session_token"]) >= 40
    assert main.token_matches(
        tmp_path / f'{"b" * 32}.session-token',
        data["session_token"],
    )
    assert not package.exists()


def test_public_session_creation_rejects_bad_upload_capability(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    file_id = "c" * 32
    (tmp_path / f"{file_id}.deb").write_bytes(b"package")
    main.store_token_digest(tmp_path / f"{file_id}.upload-token", "correct-token-value-123456789012345")

    response = TestClient(main.app).post(
        "/api/sessions",
        json={"file_id": file_id, "upload_token": "wrong-token-value-123456789012345"},
    )

    assert response.status_code == 401


def test_public_screen_requires_session_token_and_proxies_png(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    session_id = "d" * 32
    token = "session-capability-token-123456789012345"
    main.store_token_digest(tmp_path / f"{session_id}.session-token", token)

    async def fake_call_runner(method, path, json_data=None):
        assert method == "GET"
        assert path.endswith("/screen")
        return SimpleNamespace(content=b"\\x89PNG\\r\\n\\x1a\\nframe", json=lambda: {})

    monkeypatch.setattr(main, "call_runner", fake_call_runner)
    client = TestClient(main.app)

    denied = client.get(f"/api/sessions/{session_id}/screen")
    allowed = client.get(
        f"/api/sessions/{session_id}/screen",
        headers={"Authorization": f"Bearer {token}"},
    )

    assert denied.status_code == 401
    assert allowed.status_code == 200
    assert allowed.headers["content-type"] == "image/png"
    assert allowed.headers["cache-control"] == "no-store, max-age=0"
    assert allowed.content.startswith(b"\\x89PNG")


def test_public_input_proxy_checks_token_and_forwards_payload(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    session_id = "e" * 32
    token = "session-capability-token-123456789012345"
    main.store_token_digest(tmp_path / f"{session_id}.session-token", token)
    forwarded = {}

    async def fake_call_runner(method, path, json_data=None):
        forwarded.update(method=method, path=path, payload=json_data)
        return SimpleNamespace(json=lambda: {"status": "sent"})

    monkeypatch.setattr(main, "call_runner", fake_call_runner)
    response = TestClient(main.app).post(
        f"/api/sessions/{session_id}/input/click",
        headers={"Authorization": f"Bearer {token}"},
        json={"x": 120, "y": 80, "button": "left"},
    )

    assert response.status_code == 200
    assert forwarded == {
        "method": "POST",
        "path": f"/internal/sessions/{session_id}/input/click",
        "payload": {"x": 120, "y": 80, "button": "left"},
    }


def test_public_session_stop_revokes_capability_token(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    session_id = "f" * 32
    token = "session-capability-token-123456789012345"
    token_path = tmp_path / f"{session_id}.session-token"
    main.store_token_digest(token_path, token)

    async def fake_call_runner(method, path, json_data=None):
        return SimpleNamespace(json=lambda: {"id": session_id, "status": "deleted"})

    monkeypatch.setattr(main, "call_runner", fake_call_runner)
    response = TestClient(main.app).delete(
        f"/api/sessions/{session_id}",
        headers={"Authorization": f"Bearer {token}"},
    )

    assert response.status_code == 200
    assert not token_path.exists()



def test_public_application_list_and_launch_use_session_capability(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    session_id = "7" * 32
    token = "session-capability-token-123456789012345"
    main.store_token_digest(tmp_path / f"{session_id}.session-token", token)
    calls = []

    async def fake_call_runner(method, path, json_data=None):
        calls.append((method, path, json_data))
        if path.endswith("/applications"):
            return SimpleNamespace(json=lambda: {
                "id": session_id,
                "applications": [{"id": "xterm", "name": "Terminal"}],
            })
        return SimpleNamespace(json=lambda: {
            "id": session_id,
            "application_id": "xterm",
            "status": "launching",
        })

    monkeypatch.setattr(main, "call_runner", fake_call_runner)
    client = TestClient(main.app)
    headers = {"Authorization": f"Bearer {token}"}

    applications = client.get(
        f"/api/sessions/{session_id}/applications",
        headers=headers,
    )
    launch = client.post(
        f"/api/sessions/{session_id}/launch",
        headers=headers,
        json={"application_id": "xterm"},
    )

    assert applications.status_code == 200
    assert applications.json()["applications"] == [
        {"id": "xterm", "name": "Terminal"}
    ]
    assert launch.status_code == 200
    assert launch.json()["status"] == "launching"
    assert calls == [
        ("GET", f"/internal/sessions/{session_id}/applications", None),
        ("POST", f"/internal/sessions/{session_id}/launch", {"application_id": "xterm"}),
    ]


def test_health_reports_configured_session_gateway(monkeypatch):
    monkeypatch.setenv("RUNEVERYTHING_INTERNAL_TOKEN", "api-internal")
    monkeypatch.setenv("RUNEVERYTHING_RUNNER_URL", "http://runner.internal:8000")
    monkeypatch.setenv("RUNEVERYTHING_RUNNER_TOKEN", "runner-internal")

    async def fake_call_runner(method, path, json_data=None):
        assert method == "GET"
        assert path == "/internal/health"
        return SimpleNamespace(json=lambda: {"status": "ok"})

    monkeypatch.setattr(main, "call_runner", fake_call_runner)
    response = TestClient(main.app).get("/api/health")

    assert response.status_code == 200
    assert response.json()["status"] == "ok"
    assert response.json()["execution"] == "session-gateway"
    assert response.json()["desktop_transport"] == "png-snapshots"


def test_health_reports_runner_unavailable(monkeypatch):
    monkeypatch.setenv("RUNEVERYTHING_INTERNAL_TOKEN", "api-internal")
    monkeypatch.setenv("RUNEVERYTHING_RUNNER_URL", "http://runner.internal:8000")
    monkeypatch.setenv("RUNEVERYTHING_RUNNER_TOKEN", "runner-internal")

    async def failed_call_runner(method, path, json_data=None):
        from fastapi import HTTPException
        raise HTTPException(status_code=503, detail="runner unavailable")

    monkeypatch.setattr(main, "call_runner", failed_call_runner)
    response = TestClient(main.app).get("/api/health")

    assert response.status_code == 200
    assert response.json()["status"] == "degraded"
    assert response.json()["execution"] == "runner-unavailable"
