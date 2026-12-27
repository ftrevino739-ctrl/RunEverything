import io
import sys
import tarfile
from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient

RUNNER_DIR = Path(__file__).resolve().parents[1]
if str(RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(RUNNER_DIR))

from app import main, wine


class FakeContainer:
    def __init__(self, wineboot_exit=0):
        self.wineboot_exit = wineboot_exit
        self.removed = False
        self.started = False
        self.exec_commands = []
        self.archive = None

    def start(self):
        self.started = True

    def put_archive(self, path, data):
        assert path == "/home/appuser/Downloads"
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as archive:
            member = archive.getmember("program.exe")
            self.archive = (member.uid, member.gid, member.mode, archive.extractfile(member).read())
        return True

    def exec_run(self, command, **kwargs):
        self.exec_commands.append((command, kwargs))
        code = self.wineboot_exit if command == ["timeout", "90s", "wineboot", "--init"] else 0
        return SimpleNamespace(exit_code=code, output=b"")

    def remove(self, force=False, v=False):
        self.removed = True


class FakeContainers:
    def __init__(self, container):
        self.container = container
        self.created = None

    def create(self, **kwargs):
        self.created = kwargs
        return self.container

    def list(self, filters=None):
        return []


class FakeDocker:
    def __init__(self, container):
        self.containers = FakeContainers(container)


def make_client(monkeypatch, container):
    monkeypatch.setenv("RUNNER_INTERNAL_TOKEN", "test-secret")
    fake = FakeDocker(container)
    monkeypatch.setattr(main, "get_docker_client", lambda: fake)
    monkeypatch.setattr(main, "start_virtual_desktop", lambda _container: None)
    return TestClient(main.app), fake


def test_exe_session_creates_networkless_container_and_private_wine_prefix(monkeypatch):
    container = FakeContainer()
    client, docker = make_client(monkeypatch, container)
    monkeypatch.setenv("RUNNER_EXE_IMAGE", "runeverything-exe-runner:test")

    response = client.post(
        "/internal/sessions/exe",
        headers={"Authorization": "Bearer test-secret"},
        files={"file": ("sample.exe", b"MZ" + b"\x00" * 64, "application/octet-stream")},
    )

    assert response.status_code == 201
    payload = response.json()
    assert payload["format"] == "exe"
    assert payload["runtime"] == "wine"
    assert payload["desktop"]["available"] is True
    assert docker.containers.created["image"] == "runeverything-exe-runner:test"
    assert docker.containers.created["network_mode"] == "none"
    assert docker.containers.created["mem_limit"]
    assert docker.containers.created["nano_cpus"] > 0
    assert docker.containers.created["pids_limit"] > 0
    assert docker.containers.created["cap_drop"] == ["ALL"]
    assert docker.containers.created["security_opt"] == ["no-new-privileges:true"]
    assert "volumes" not in docker.containers.created
    assert "ports" not in docker.containers.created
    assert container.archive == (10001, 10001, 0o500, b"MZ" + b"\x00" * 64)
    wineboot = next(item for item in container.exec_commands if item[0] == ["timeout", "90s", "wineboot", "--init"])
    assert wineboot[1]["user"] == "10001:10001"
    assert wineboot[1]["environment"]["WINEPREFIX"] == "/home/appuser/.wine"
    assert wineboot[1]["environment"]["WINEARCH"] == "win64"


def test_exe_session_rejects_other_formats_and_unauthorized_calls(monkeypatch):
    container = FakeContainer()
    client, _ = make_client(monkeypatch, container)

    wrong_format = client.post(
        "/internal/sessions/exe",
        headers={"Authorization": "Bearer test-secret"},
        files={"file": ("sample.deb", b"bytes", "application/octet-stream")},
    )
    unauthorized = client.post(
        "/internal/sessions/exe",
        files={"file": ("sample.exe", b"MZ", "application/octet-stream")},
    )

    assert wrong_format.status_code == 415
    assert unauthorized.status_code == 401
    assert not container.started


def test_failed_wine_prefix_initialization_removes_container(monkeypatch):
    container = FakeContainer(wineboot_exit=1)
    client, _ = make_client(monkeypatch, container)

    response = client.post(
        "/internal/sessions/exe",
        headers={"Authorization": "Bearer test-secret"},
        files={"file": ("sample.exe", b"MZ", "application/octet-stream")},
    )

    assert response.status_code == 422
    assert container.removed is True

def test_exe_session_explains_docker_seccomp_socket_regression(monkeypatch):
    container = FakeContainer(wineboot_exit=1)
    original_exec = container.exec_run

    def fail_with_seccomp_signature(command, **kwargs):
        if command == ["timeout", "90s", "wineboot", "--init"]:
            container.exec_commands.append((command, kwargs))
            return SimpleNamespace(exit_code=1, output=b"wine: socket : Function not implemented")
        return original_exec(command, **kwargs)

    container.exec_run = fail_with_seccomp_signature
    client, _ = make_client(monkeypatch, container)

    response = client.post(
        "/internal/sessions/exe",
        headers={"Authorization": "Bearer test-secret"},
        files={"file": ("sample.exe", b"MZ" + b"\x00" * 64, "application/octet-stream")},
    )

    assert response.status_code == 422
    detail = response.json()["detail"]
    assert "socket syscall failure" in detail
    assert "cause is not established" in detail
    assert "do not use seccomp=unconfined" in detail
    assert any(command[:3] == ["/bin/sh", "-lc", "strace -f -qq -e trace=network -o /tmp/runeverything-wineboot.strace timeout 30s wineboot --init >/tmp/runeverything-wineboot.stdout 2>&1 || true; tail -n 80 /tmp/runeverything-wineboot.strace 2>/dev/null; cat /tmp/runeverything-wineboot.stdout 2>/dev/null"] for command, _kwargs in container.exec_commands)
    assert container.removed is True
