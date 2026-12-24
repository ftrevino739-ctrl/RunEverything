"""Tests for backend capability cleanup and runner maintenance relay."""

import os
import sys
import time
from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app import main


def test_backend_maintenance_revokes_expired_session_and_upload_tokens(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setenv("RUNEVERYTHING_INTERNAL_TOKEN", "api-internal")
    session_id = "9" * 32
    main.store_token_digest(tmp_path / f"{session_id}.session-token", "session-token-value-123456789012345")
    upload_id = "8" * 32
    upload_token_path = tmp_path / f"{upload_id}.upload-token"
    main.store_token_digest(upload_token_path, "upload-token-value-123456789012345")
    upload_path = tmp_path / f"{upload_id}.deb"
    upload_path.write_bytes(b"expired upload")
    old_time = time.time() - 7200
    os.utime(upload_token_path, (old_time, old_time))

    async def fake_call_runner(method, path, json_data=None):
        assert method == "POST"
        assert path == "/internal/maintenance/cleanup"
        return SimpleNamespace(json=lambda: {"removed": [session_id, "../invalid"]})

    monkeypatch.setattr(main, "call_runner", fake_call_runner)
    response = TestClient(main.app).post(
        "/internal/maintenance/cleanup",
        headers={"Authorization": "Bearer api-internal"},
    )

    assert response.status_code == 200
    data = response.json()
    assert data["removed_sessions"] == [session_id]
    assert data["removed_session_tokens"] == 1
    assert data["expired_uploads"] == 1
    assert not (tmp_path / f"{session_id}.session-token").exists()
    assert not upload_token_path.exists()
    assert not upload_path.exists()
