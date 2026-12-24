import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi.testclient import TestClient

RUNNER_DIR = Path(__file__).resolve().parents[1]
if str(RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(RUNNER_DIR))

from app import main


class FakeContainer:
    def __init__(self, session_id, created):
        self.attrs = {
            "Created": created,
            "Config": {"Labels": {
                "app": "runeverything",
                "runeverything.disposable": "true",
                "runeverything.session": session_id,
            }},
        }
        self.removed = False

    def reload(self):
        return None

    def remove(self, force=False, v=False):
        self.removed = True


class FakeContainers:
    def __init__(self, items):
        self.items = items
        self.filters = None

    def list(self, all=False, filters=None):
        self.filters = filters
        return self.items


class FakeDocker:
    def __init__(self, items):
        self.containers = FakeContainers(items)


def test_cleanup_removes_only_expired_disposable_sessions(monkeypatch):
    now = datetime.now(timezone.utc)
    expired = FakeContainer("a" * 32, (now - timedelta(hours=2)).isoformat())
    recent = FakeContainer("b" * 32, (now - timedelta(minutes=5)).isoformat())
    invalid = FakeContainer("not-a-session-id", (now - timedelta(hours=3)).isoformat())
    docker = FakeDocker([expired, recent, invalid])

    monkeypatch.setenv("RUNNER_INTERNAL_TOKEN", "test-secret")
    monkeypatch.setenv("RUNNER_SESSION_TTL_SECONDS", "3600")
    monkeypatch.setattr(main, "get_docker_client", lambda: docker)
    client = TestClient(main.app)

    response = client.post(
        "/internal/maintenance/cleanup",
        headers={"Authorization": "Bearer test-secret"},
    )

    assert response.status_code == 200
    assert response.json()["removed"] == ["a" * 32]
    assert expired.removed is True
    assert recent.removed is False
    assert invalid.removed is False
    assert docker.containers.filters == {
        "label": ["app=runeverything", "runeverything.disposable=true"]
    }


def test_cleanup_requires_internal_authentication(monkeypatch):
    monkeypatch.setenv("RUNNER_INTERNAL_TOKEN", "test-secret")
    client = TestClient(main.app)

    response = client.post("/internal/maintenance/cleanup")

    assert response.status_code == 401
