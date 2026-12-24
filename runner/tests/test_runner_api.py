import io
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
        self.exec_commands = []

    def start(self):
        self.started = True

    def put_archive(self, path, data):
        assert path == "/root"
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as archive:
            member = archive.getmember("package.deb")
            assert member.size > 0
        self.archive_received = True
        return True

    def exec_run(self, command, demux=False, **kwargs):
        self.exec_command = command
        self.exec_commands.append((command, kwargs))
        if command and command[0] == "dpkg":
            return SimpleNamespace(exit_code=self.exit_code, output=self.output)
        if command and command[0] == "/bin/sh" and len(command) > 2 and "find /usr/share/applications" in command[2]:
            return SimpleNamespace(exit_code=0, output=b"/usr/share/applications/xterm.desktop\n")
        if command and command[0] == "awk":
            return SimpleNamespace(exit_code=0, output=b"Sample Terminal\n")
        if command and command[0] == "import":
            return SimpleNamespace(exit_code=0, output=b"\x89PNG\r\n\x1a\nmock-png")
        return SimpleNamespace(exit_code=0, output=b"")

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

    def list(self, all=False, filters=None):
        return []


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
    assert data["status"] == "ready"
    assert data["desktop"]["available"] is True
    assert data["desktop"]["mode"] == "authenticated-png-snapshots"
    assert data["execution"]["available"] is False
    assert container.started and container.archive_received
    assert ["test", "-s", "/root/package.deb"] in [entry[0] for entry in container.exec_commands]
    assert ["dpkg", "-i", "/root/package.deb"] in [entry[0] for entry in container.exec_commands]
    assert any(entry[0][0] == "/bin/sh" and "Xvfb :99" in entry[0][2] for entry in container.exec_commands)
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



def test_applications_lists_desktop_entries_without_running_them(monkeypatch):
    container = FakeContainer()
    client = client_for(monkeypatch, FakeDocker(container))

    response = client.get(
        "/internal/sessions/" + "a" * 32 + "/applications",
        headers={"Authorization": "Bearer test-secret"},
    )

    assert response.status_code == 200
    assert response.json()["applications"] == [
        {"id": "xterm", "name": "Sample Terminal"}
    ]
    assert any(command[0][0] == "/bin/sh" and "find /usr/share/applications" in command[0][2] for command in container.exec_commands)


def test_launch_only_allows_an_installed_desktop_application(monkeypatch):
    container = FakeContainer()
    client = client_for(monkeypatch, FakeDocker(container))

    response = client.post(
        "/internal/sessions/" + "a" * 32 + "/launch",
        json={"application_id": "xterm"},
        headers={"Authorization": "Bearer test-secret"},
    )

    assert response.status_code == 200
    assert response.json()["status"] == "launching"
    launch = [entry for entry in container.exec_commands if entry[0][0] == "gtk-launch"]
    assert launch
    assert launch[0][0] == ["gtk-launch", "xterm"]
    assert launch[0][1]["user"] == "10001:10001"
    assert launch[0][1]["detach"] is True


def test_launch_rejects_unknown_application_id(monkeypatch):
    container = FakeContainer()
    client = client_for(monkeypatch, FakeDocker(container))

    response = client.post(
        "/internal/sessions/" + "a" * 32 + "/launch",
        json={"application_id": "not-installed"},
        headers={"Authorization": "Bearer test-secret"},
    )

    assert response.status_code == 404
    assert not any(command[0][0] == "gtk-launch" for command in container.exec_commands)


def test_screen_endpoint_returns_png_without_cache(monkeypatch):
    container = FakeContainer()
    client = client_for(monkeypatch, FakeDocker(container))

    response = client.get(
        "/internal/sessions/" + "a" * 32 + "/screen",
        headers={"Authorization": "Bearer test-secret"},
    )

    assert response.status_code == 200
    assert response.headers["content-type"] == "image/png"
    assert response.headers["cache-control"] == "no-store, max-age=0"
    assert response.content.startswith(b"\x89PNG\r\n\x1a\n")


def test_mouse_and_keyboard_input_are_allowlisted(monkeypatch):
    container = FakeContainer()
    client = client_for(monkeypatch, FakeDocker(container))
    session_id = "a" * 32
    headers = {"Authorization": "Bearer test-secret"}

    click = client.post(
        f"/internal/sessions/{session_id}/input/click",
        headers=headers,
        json={"x": 640, "y": 400, "button": "left"},
    )
    key = client.post(
        f"/internal/sessions/{session_id}/input/key",
        headers=headers,
        json={"key": "ctrl+l"},
    )
    typed = client.post(
        f"/internal/sessions/{session_id}/input/text",
        headers=headers,
        json={"text": "hello"},
    )
    rejected = client.post(
        f"/internal/sessions/{session_id}/input/key",
        headers=headers,
        json={"key": "exec rm -rf /"},
    )
    control_char = client.post(
        f"/internal/sessions/{session_id}/input/text",
        headers=headers,
        json={"text": "hello\nworld"},
    )

    assert click.status_code == 200
    assert key.status_code == 200
    assert typed.status_code == 200
    assert rejected.status_code == 422
    assert control_char.status_code == 400
    commands = [entry[0] for entry in container.exec_commands]
    assert ["xdotool", "mousemove", "--sync", "640", "400", "click", "1"] in commands
    assert ["xdotool", "key", "ctrl+l"] in commands
    assert ["xdotool", "type", "--clearmodifiers", "--delay", "1", "--", "hello"] in commands


def test_desktop_endpoints_require_runner_authentication(monkeypatch):
    container = FakeContainer()
    client = client_for(monkeypatch, FakeDocker(container))

    response = client.get("/internal/sessions/" + "a" * 32 + "/screen")

    assert response.status_code == 401
    assert not container.exec_commands



def test_runner_rejects_new_session_when_capacity_is_full(monkeypatch):
    container = FakeContainer()
    fake_docker = FakeDocker(container)

    def full_capacity(filters=None):
        assert filters == {
            "label": ["app=runeverything", "runeverything.disposable=true"]
        }
        return [FakeContainer(), FakeContainer()]

    fake_docker.containers.list = full_capacity
    client = client_for(monkeypatch, fake_docker)
    monkeypatch.setattr(main, "MAX_ACTIVE_SESSIONS", 2)

    response = client.post(
        "/internal/sessions",
        headers={"Authorization": "Bearer test-secret"},
        files={"file": ("demo.deb", b"deb-package-bytes", "application/vnd.debian.binary-package")},
    )

    assert response.status_code == 429
    assert container.started is False


def test_runner_health_reports_docker_runtime_ready(monkeypatch):
    fake = FakeDocker(FakeContainer())
    monkeypatch.setattr(main, "get_docker_client", lambda: fake)

    response = TestClient(main.app).get("/internal/health")

    assert response.status_code == 200
    assert response.json() == {
        "status": "ok",
        "runtime": "docker",
        "execution": "isolated",
    }


def test_runner_health_fails_when_docker_runtime_is_unavailable(monkeypatch):
    from fastapi import HTTPException

    def unavailable():
        raise HTTPException(status_code=503, detail="Docker unavailable")

    monkeypatch.setattr(main, "get_docker_client", unavailable)
    response = TestClient(main.app).get("/internal/health")

    assert response.status_code == 503
    assert response.json()["detail"] == "Docker runtime unavailable"
