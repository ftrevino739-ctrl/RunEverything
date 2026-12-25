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


class Container:
    def __init__(self):
        self.removed = False
        self.commands = []
        self.settings = None
        self.archive = None
        self.status = "running"

    def start(self):
        pass

    def put_archive(self, path, data):
        assert path == "/home/appuser/Downloads"
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as archive:
            member = archive.getmember("program.exe")
            assert member.size > 2
        self.archive = data
        return True

    def exec_run(self, command, **kwargs):
        self.commands.append((command, kwargs))
        if command[0] == "import":
            return SimpleNamespace(exit_code=0, output=b"\\x89PNG\\r\\n\\x1a\\nmock")
        return SimpleNamespace(exit_code=0, output=b"")

    def remove(self, force=False, v=False):
        self.removed = True

    def reload(self):
        pass


class Containers:
    def __init__(self, container):
        self.container = container
        self.created = None

    def create(self, **kwargs):
        self.created = kwargs
        self.container.settings = kwargs
        return self.container

    def get(self, name):
        if self.container.removed:
            raise KeyError(name)
        return self.container

    def list(self, filters=None, all=False):
        return []


class Docker:
    def __init__(self, container):
        self.containers = Containers(container)


def setup(monkeypatch):
    container = Container()
    docker = Docker(container)
    monkeypatch.setenv("RUNNER_INTERNAL_TOKEN", "wine-test-secret")
    monkeypatch.setenv("RUNNER_EXE_IMAGE", "runeverything-exe-runner:dev")
    monkeypatch.setattr(main, "get_docker_client", lambda: docker)
    return TestClient(main.app), container


def test_exe_session_uses_networkless_disposable_wine_container(monkeypatch):
    client, container = setup(monkeypatch)
    response = client.post(
        "/internal/sessions/exe",
        headers={"Authorization": "Bearer wine-test-secret"},
        files={"file": ("demo.exe", b"MZ" + b"\x00" * 128, "application/octet-stream")},
    )
    assert response.status_code == 201, response.text
    payload = response.json()
    assert payload["format"] == "exe"
    assert payload["runtime"] == "wine"
    assert payload["desktop"]["available"] is True
    settings = container.settings
    assert settings["image"] == "runeverything-exe-runner:dev"
    assert settings["network_mode"] == "none"
    assert settings["cap_drop"] == ["ALL"]
    assert settings["security_opt"] == ["no-new-privileges:true"]
    assert settings["mem_limit"] and settings["nano_cpus"] and settings["pids_limit"]
    assert "volumes" not in settings and "ports" not in settings
    assert any(command[0][:4] == ["timeout", "90s", "wineboot", "--init"] for command in container.commands)
    assert any("runeverything-exe.desktop" in str(command[0]) for command in container.commands)


def test_exe_session_rejects_wrong_extension_and_empty_file(monkeypatch):
    client, container = setup(monkeypatch)
    headers = {"Authorization": "Bearer wine-test-secret"}
    wrong = client.post("/internal/sessions/exe", headers=headers, files={"file": ("setup.msi", b"data")})
    empty = client.post("/internal/sessions/exe", headers=headers, files={"file": ("empty.exe", b"")})
    assert wrong.status_code == 415
    assert empty.status_code == 400
    assert container.settings is None


def test_exe_session_removes_container_when_wine_prefix_fails(monkeypatch):
    client, container = setup(monkeypatch)
    original = container.exec_run

    def fail_wineboot(command, **kwargs):
        if "wineboot" in command:
            return SimpleNamespace(exit_code=1, output=b"wine error")
        return original(command, **kwargs)

    container.exec_run = fail_wineboot
    response = client.post(
        "/internal/sessions/exe",
        headers={"Authorization": "Bearer wine-test-secret"},
        files={"file": ("demo.exe", b"MZ" + b"\x00" * 128)},
    )
    assert response.status_code == 422
    assert "wine error" in response.json()["detail"]
    assert container.removed is True



def test_virtual_desktop_x_server_is_local_only_and_accepts_container_user_clients():
    calls = []
    container = SimpleNamespace(
        exec_run=lambda command, **kwargs: calls.append((command, kwargs)) or SimpleNamespace(exit_code=0)
    )
    main.start_virtual_desktop(container)

    assert len(calls) == 1
    script = calls[0][0][-1]
    assert "Xvfb :99" in script
    assert "-nolisten tcp" in script
    assert "-ac" in script
    assert "runuser -u appuser" in script
