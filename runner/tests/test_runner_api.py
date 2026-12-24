import sys
import tarfile
from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient

RUNNER_DIR = Path(__file__).resolve().parents[1]
if str(RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(RUNNER_DIR))

from app import main


class FakeContainer:
    def __init__(self, exit_code=0, output=b""):
        self.exit_code = exit_code
        self.output = output
        self.removed = False
        self.started = False
        self.archive_received = False
        self.exec_command = None
        self.kwargs = None
        self.status = "running"

    def start(self):
        self.started = True

    def put_archive(self, path, data):
        assert path == "/tmp"
        with tarfile.open(fileobj=data, mode="r:") as archive:
            member = archive.getmember("package.deb")
            assert member.size > 0
        self.archive_received = True
        return True

    def exec_run(self, command, demux=False):
        self.exec_command = command
        return SimpleNamespace(exit_code=self.exit_code, output=self.output)

    def remove(self, force=False, v=False):
        self.removed = True

    def reload(self):
        return None


class FakeContainers:
    def __init__(self, container):
        self.container = container
        self.created = None

    def create(self, **kwargs):
        self.created = kwargs
        self.container.kwargs = kwargs
        return self.container

    def get(self, name):
        if self.container.removed:
            raise KeyError(name)
        return self.container


class FakeDocker:
    def __init__(self, container):
        self.containers = FakeContainers(container)


def client_for(monkeypatch, fake):
    monkeypatch.setenv("RUNNER_INTERNAL_TOKEN", "test-secret")
    monkeypatch.setattr(main, "get_docker_client", lambda: fake)
    return TestClient(main.app)


def test_create_session_installs_inside_hardened_networkless_container(monkeypatch):
    container = FakeContainer()
    client = client_for(monkeypatch, FakeDocker(container))

    response = client.post(
        "/internal/sessions",
        headers={"Authorization": "Bearer test-secret"},
        files={"file": ("demo.deb", b"deb-package-bytes", "application/vnd.debian.binary-package")},
    )

    assert response.status_code == 201
    data = response.json()
    assert data["status"] == "installed"
    assert data["execution"]["available"] is False
    assert container.started and container.archive_received
    assert container.exec_command == ["dpkg", "-i", "/tmp/package.deb"]
    settings = container.kwargs
    assert settings["network_mode"] == "none"
    assert settings["user"] == "0:0"
    assert settings["cap_drop"] == ["ALL"]
    assert settings["cap_add"] == ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID"]
    assert settings["security_opt"] == ["no-new-privileges:true"]
    assert settings["mem_limit"]
    assert settings["pids_limit"]
    assert "volumes" not in settings
    assert "ports" not in settings


def test_failed_install_removes_container(monkeypatch):
    container = FakeContainer(exit_code=1, output=b"dependency missing")
    client = client_for(monkeypatch, FakeDocker(container))

    response = client.post(
        "/internal/sessions",
        headers={"Authorization": "Bearer test-secret"},
        files={"file": ("demo.deb", b"deb-package-bytes", "application/vnd.debian.binary-package")},
    )

    assert response.status_code == 422
    assert container.removed is True


def test_runner_rejects_missing_or_invalid_token(monkeypatch):
    container = FakeContainer()
    client = client_for(monkeypatch, FakeDocker(container))

    missing = client.post(
        "/internal/sessions",
        files={"file": ("demo.deb", b"bytes", "application/vnd.debian.binary-package")},
    )
    invalid = client.post(
        "/internal/sessions",
        headers={"Authorization": "Bearer wrong"},
        files={"file": ("demo.deb", b"bytes", "application/vnd.debian.binary-package")},
    )

    assert missing.status_code == 401
    assert invalid.status_code == 401
    assert container.started is False


def test_runner_rejects_non_deb_and_empty_upload(monkeypatch):
    container = FakeContainer()
    client = client_for(monkeypatch, FakeDocker(container))

    wrong_type = client.post(
        "/internal/sessions",
        headers={"Authorization": "Bearer test-secret"},
        files={"file": ("setup.exe", b"bytes", "application/octet-stream")},
    )
    empty = client.post(
        "/internal/sessions",
        headers={"Authorization": "Bearer test-secret"},
        files={"file": ("empty.deb", b"", "application/vnd.debian.binary-package")},
    )

    assert wrong_type.status_code == 415
    assert empty.status_code == 400
    assert container.started is False


def test_runner_enforces_upload_size_limit(monkeypatch):
    container = FakeContainer()
    client = client_for(monkeypatch, FakeDocker(container))
    monkeypatch.setattr(main, "MAX_PACKAGE_BYTES", 3)

    response = client.post(
        "/internal/sessions",
        headers={"Authorization": "Bearer test-secret"},
        files={"file": ("large.deb", b"four", "application/vnd.debian.binary-package")},
    )

    assert response.status_code == 413
    assert container.started is False


def test_session_id_validation_prevents_arbitrary_container_lookup(monkeypatch):
    container = FakeContainer()
    client = client_for(monkeypatch, FakeDocker(container))

    response = client.get(
        "/internal/sessions/not-valid",
        headers={"Authorization": "Bearer test-secret"},
    )
    delete = client.delete(
        "/internal/sessions/not-valid",
        headers={"Authorization": "Bearer test-secret"},
    )

    assert response.status_code == 400
    assert delete.status_code == 400
    assert container.started is False
