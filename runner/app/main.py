"""Private Linux package runner.

This service is intended for a private network only. It never executes uploaded
packages on the runner host; package installation happens inside a disposable
Docker container with no network, no host mounts and strict resource limits.
"""

from __future__ import annotations

import hmac
import io
import os
import re
import tarfile
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal

from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field

SESSION_ID = re.compile(r"^[a-f0-9]{32}$")
APPLICATION_ID = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")
DESKTOP_WIDTH = 1280
DESKTOP_HEIGHT = 800
MAX_PACKAGE_BYTES = int(os.getenv("RUNNER_MAX_PACKAGE_BYTES", str(512 * 1024 * 1024)))
RUNNER_IMAGE = os.getenv("RUNNER_IMAGE", "runeverything-deb-runner:dev")
MEMORY_LIMIT = os.getenv("RUNNER_MEMORY_LIMIT", "1g")
CPU_LIMIT = float(os.getenv("RUNNER_CPU_LIMIT", "1.0"))
PIDS_LIMIT = int(os.getenv("RUNNER_PIDS_LIMIT", "256"))
MAX_ACTIVE_SESSIONS = max(1, int(os.getenv("RUNNER_MAX_ACTIVE_SESSIONS", "4")))

app = FastAPI(title="RunEverything Private Runner", version="0.1.0")


def get_docker_client():
    try:
        import docker
    except ImportError as exc:
        raise HTTPException(status_code=503, detail="Docker SDK is not installed") from exc
    try:
        client = docker.from_env()
        client.ping()
        return client
    except Exception as exc:
        raise HTTPException(status_code=503, detail="Private container runtime is unavailable") from exc


def authenticate(authorization: str | None) -> None:
    expected = os.getenv("RUNNER_INTERNAL_TOKEN", "")
    if not expected:
        raise HTTPException(status_code=503, detail="Runner internal token is not configured")
    supplied = authorization.removeprefix("Bearer ").strip() if authorization else ""
    if not hmac.compare_digest(supplied, expected):
        raise HTTPException(status_code=401, detail="Invalid runner credentials")


def container_name(session_id: str) -> str:
    if not SESSION_ID.fullmatch(session_id):
        raise HTTPException(status_code=400, detail="Invalid session ID")
    return f"runeverything-session-{session_id}"


def _package_archive(upload: UploadFile, size: int) -> bytes:
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w") as tar:
        upload.file.seek(0)
        info = tarfile.TarInfo("package.deb")
        info.size = size
        info.mode = 0o400
        tar.addfile(info, upload.file)
    return archive.getvalue()


def desktop_environment() -> dict[str, str]:
    return {
        "DISPLAY": ":99",
        "HOME": "/home/appuser",
        "XDG_RUNTIME_DIR": "/tmp/runtime-app",
        "XDG_DATA_HOME": "/home/appuser/.local/share",
        "XDG_DATA_DIRS": "/home/appuser/.local/share:/usr/local/share:/usr/share",
        "DBUS_SESSION_BUS_ADDRESS": "unix:path=/tmp/runeverything-dbus",
    }


def start_virtual_desktop(container) -> None:
    # This is a fixed command. No package metadata or user input is interpolated.
    script = """set -eu
mkdir -p /tmp/runtime-app
chown 10001:10001 /tmp/runtime-app
chmod 700 /tmp/runtime-app
Xvfb :99 -screen 0 1280x800x24 -nolisten tcp -noreset -ac >/tmp/runeverything-xvfb.log 2>&1 &
for attempt in $(seq 1 40); do
  if xdpyinfo -display :99 >/dev/null 2>&1; then break; fi
  sleep 0.25
done
xdpyinfo -display :99 >/dev/null
dbus-daemon --session --fork --address=unix:path=/tmp/runeverything-dbus >/tmp/runeverything-dbus.log 2>&1 || true
runuser -u appuser -- env DISPLAY=:99 XDG_RUNTIME_DIR=/tmp/runtime-app DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/runeverything-dbus openbox >/tmp/runeverything-openbox.log 2>&1 &
sleep 1
"""
    result = container.exec_run(["/bin/sh", "-lc", script], user="0:0")
    if result.exit_code != 0:
        raise RuntimeError("Could not start the isolated virtual desktop")


def get_session_container(session_id: str):
    name = container_name(session_id)
    client = get_docker_client()
    try:
        container = client.containers.get(name)
        container.reload()
    except Exception as exc:
        raise HTTPException(status_code=404, detail="Session not found") from exc
    if container.status != "running":
        raise HTTPException(status_code=409, detail="Session container is not running")
    return container


def command_output(result) -> bytes:
    output = result.output or b""
    if isinstance(output, tuple):
        output = b"\n".join(part for part in output if part)
    return output if isinstance(output, bytes) else str(output).encode("utf-8", errors="replace")


def list_desktop_applications(container) -> list[dict[str, str]]:
    listing = container.exec_run(
        ["/bin/sh", "-lc", "find /usr/share/applications /usr/local/share/applications /home/appuser/.local/share/applications -maxdepth 5 -type f -name '*.desktop' -print 2>/dev/null | sort | head -200"],
        user="0:0",
    )
    if listing.exit_code != 0:
        raise HTTPException(status_code=503, detail="Could not inspect installed desktop applications")
    applications: list[dict[str, str]] = []
    awk_script = 'BEGIN { inside=0 } /^\\[Desktop Entry\\]$/ { inside=1; next } /^\\[/ { if (inside) exit } inside && /^Name=/ { sub(/^Name=/, ""); print; exit }'
    for raw_path in command_output(listing).decode("utf-8", errors="replace").splitlines():
        path = raw_path.strip()
        desktop_path = Path(path)
        app_id = desktop_path.name.removesuffix(".desktop")
        for applications_root in (
            Path("/usr/share/applications"),
            Path("/usr/local/share/applications"),
            Path("/home/appuser/.local/share/applications"),
        ):
            try:
                app_id = str(desktop_path.relative_to(applications_root)).replace("/", "-").removesuffix(".desktop")
                break
            except ValueError:
                continue
        if not APPLICATION_ID.fullmatch(app_id):
            continue
        name_result = container.exec_run(["awk", awk_script, path], user="0:0")
        display_name = command_output(name_result).decode("utf-8", errors="replace").strip()[:160]
        applications.append({"id": app_id, "name": display_name or app_id})
    return applications


class ClickInput(BaseModel):
    x: int = Field(ge=0, le=DESKTOP_WIDTH - 1)
    y: int = Field(ge=0, le=DESKTOP_HEIGHT - 1)
    button: Literal["left", "middle", "right"] = "left"


class MouseMoveInput(BaseModel):
    x: int = Field(ge=0, le=DESKTOP_WIDTH - 1)
    y: int = Field(ge=0, le=DESKTOP_HEIGHT - 1)


class MouseButtonInput(BaseModel):
    x: int = Field(ge=0, le=DESKTOP_WIDTH - 1)
    y: int = Field(ge=0, le=DESKTOP_HEIGHT - 1)
    button: Literal["left", "middle", "right"] = "left"
    action: Literal["down", "up"]


class TextInput(BaseModel):
    text: str = Field(min_length=1, max_length=256)


class LaunchInput(BaseModel):
    application_id: str = Field(min_length=1, max_length=128)


class KeyInput(BaseModel):
    key: Literal[
        "Return", "Escape", "Tab", "space", "BackSpace", "Delete",
        "Left", "Right", "Up", "Down", "Home", "End",
        "Page_Up", "Page_Down", "F5", "F11",
        "ctrl+c", "ctrl+v", "ctrl+x", "ctrl+a", "ctrl+l",
        "ctrl+w", "ctrl+q", "alt+F4",
    ]


@app.get("/internal/health")
def health() -> dict[str, Any]:
    try:
        get_docker_client()
    except HTTPException as exc:
        raise HTTPException(status_code=503, detail="Docker runtime unavailable") from exc
    return {"status": "ok", "runtime": "docker", "execution": "isolated"}


@app.post("/internal/sessions", status_code=201)
async def create_session(
    file: UploadFile = File(...),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    authenticate(authorization)
    filename = Path(file.filename or "package.deb").name
    if Path(filename).suffix.lower() != ".deb":
        raise HTTPException(status_code=415, detail="Only .deb packages are supported by this runner")

    size = 0
    while chunk := await file.read(1024 * 1024):
        size += len(chunk)
        if size > MAX_PACKAGE_BYTES:
            await file.close()
            raise HTTPException(status_code=413, detail="Package exceeds the runner upload limit")
    if size == 0:
        await file.close()
        raise HTTPException(status_code=400, detail="Uploaded package is empty")

    session_id = uuid.uuid4().hex
    name = container_name(session_id)
    client = get_docker_client()
    try:
        active = client.containers.list(
            filters={"label": ["app=runeverything", "runeverything.disposable=true"]},
        )
    except Exception as exc:
        raise HTTPException(status_code=503, detail="Could not check active runner capacity") from exc
    if len(active) >= MAX_ACTIVE_SESSIONS:
        raise HTTPException(status_code=429, detail="Runner session capacity has been reached")

    container = None
    archive: bytes | None = None
    try:
        archive = _package_archive(file, size)
        container = client.containers.create(
            image=RUNNER_IMAGE,
            name=name,
            command=["/bin/sh", "-lc", "while :; do sleep 3600; done"],
            detach=True,
            user="0:0",
            network_mode="none",
            mem_limit=MEMORY_LIMIT,
            nano_cpus=int(CPU_LIMIT * 1_000_000_000),
            pids_limit=PIDS_LIMIT,
            cap_drop=["ALL"],
            cap_add=["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID"],
            security_opt=["no-new-privileges:true"],
            read_only=False,
            tmpfs={
                "/tmp": "rw,nosuid,nodev,size=256m",
                "/run": "rw,nosuid,nodev,size=64m",
                "/var/tmp": "rw,nosuid,nodev,size=64m",
            },
            labels={
                "app": "runeverything",
                "runeverything.session": session_id,
                "runeverything.disposable": "true",
            },
        )
        container.start()
        if not container.put_archive("/root", archive):
            raise RuntimeError("Could not transfer package into isolated container")
        staged = container.exec_run(["test", "-s", "/root/package.deb"], user="0:0")
        if staged.exit_code != 0:
            raise RuntimeError("Docker archive transfer did not stage /root/package.deb")
        result = container.exec_run(["dpkg", "-i", "/root/package.deb"], demux=True)
        if result.exit_code != 0:
            output = result.output or b""
            if isinstance(output, tuple):
                output = b"\n".join(part for part in output if part)
            detail = output.decode("utf-8", errors="replace")[-4000:] if isinstance(output, bytes) else str(output)[-4000:]
            raise HTTPException(status_code=422, detail=f"Package installation failed inside sandbox: {detail}")
        start_virtual_desktop(container)
        return {
            "id": session_id,
            "status": "ready",
            "format": "deb",
            "container": "isolated",
            "desktop": {
                "available": True,
                "mode": "authenticated-png-snapshots",
                "width": DESKTOP_WIDTH,
                "height": DESKTOP_HEIGHT,
                "input": True,
            },
            "execution": {
                "available": False,
                "reason": "Desktop control is available only through the private runner API until the public session gateway is enabled.",
            },
        }
    except HTTPException:
        if container is not None:
            try:
                container.remove(force=True, v=True)
            except Exception:
                pass
        raise
    except Exception as exc:
        if container is not None:
            try:
                container.remove(force=True, v=True)
            except Exception:
                pass
        raise HTTPException(status_code=503, detail="Could not create isolated package session") from exc
    finally:
        await file.close()


@app.post("/internal/maintenance/cleanup")
def cleanup_expired_sessions(
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """Remove disposable sessions older than the configured TTL."""
    authenticate(authorization)
    ttl_seconds = max(60, int(os.getenv("RUNNER_SESSION_TTL_SECONDS", "3600")))
    cutoff = datetime.now(timezone.utc) - timedelta(seconds=ttl_seconds)
    client = get_docker_client()
    removed: list[str] = []
    failures = 0
    try:
        containers = client.containers.list(
            all=True,
            filters={"label": ["app=runeverything", "runeverything.disposable=true"]},
        )
    except Exception as exc:
        raise HTTPException(status_code=503, detail="Could not enumerate runner sessions") from exc

    for container in containers:
        try:
            container.reload()
            labels = (container.attrs.get("Config") or {}).get("Labels") or {}
            session_id = labels.get("runeverything.session", "")
            if not SESSION_ID.fullmatch(session_id):
                continue
            created = container.attrs.get("Created")
            if not created:
                continue
            created_at = datetime.fromisoformat(created.replace("Z", "+00:00"))
            if created_at.tzinfo is None:
                created_at = created_at.replace(tzinfo=timezone.utc)
            if created_at < cutoff:
                container.remove(force=True, v=True)
                removed.append(session_id)
        except Exception:
            failures += 1
    return {"removed": removed, "count": len(removed), "failures": failures, "ttl_seconds": ttl_seconds}


@app.get("/internal/sessions/{session_id}")
def get_session(
    session_id: str,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    authenticate(authorization)
    name = container_name(session_id)
    client = get_docker_client()
    try:
        container = client.containers.get(name)
        container.reload()
    except Exception as exc:
        raise HTTPException(status_code=404, detail="Session not found") from exc
    return {"id": session_id, "status": container.status, "container": "isolated"}


@app.get("/internal/sessions/{session_id}/applications")
def get_applications(
    session_id: str,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    authenticate(authorization)
    container = get_session_container(session_id)
    return {"id": session_id, "applications": list_desktop_applications(container)}


@app.post("/internal/sessions/{session_id}/launch")
def launch_application(
    session_id: str,
    request: LaunchInput,
    authorization: str | None = Header(default=None),
) -> dict[str, str]:
    authenticate(authorization)
    application_id = request.application_id
    if not APPLICATION_ID.fullmatch(application_id):
        raise HTTPException(status_code=400, detail="Invalid desktop application ID")
    container = get_session_container(session_id)
    known_ids = {item["id"] for item in list_desktop_applications(container)}
    if application_id not in known_ids:
        raise HTTPException(status_code=404, detail="Desktop application is not installed")
    try:
        container.exec_run(
            ["gtk-launch", application_id],
            detach=True,
            user="10001:10001",
            environment=desktop_environment(),
        )
    except Exception as exc:
        raise HTTPException(status_code=503, detail="Could not start desktop application") from exc
    return {"id": session_id, "application_id": application_id, "status": "launching"}


@app.get("/internal/sessions/{session_id}/screen")
def get_screen(
    session_id: str,
    authorization: str | None = Header(default=None),
) -> Response:
    authenticate(authorization)
    container = get_session_container(session_id)
    result = container.exec_run(
        ["import", "-display", ":99", "-window", "root", "png:-"],
        user="0:0",
        environment=desktop_environment(),
    )
    image_bytes = command_output(result)
    if result.exit_code != 0 or not image_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        raise HTTPException(status_code=503, detail="Could not capture virtual desktop")
    return Response(
        content=image_bytes,
        media_type="image/png",
        headers={"Cache-Control": "no-store, max-age=0", "X-Content-Type-Options": "nosniff"},
    )


@app.post("/internal/sessions/{session_id}/input/click")
def send_click(
    session_id: str,
    request: ClickInput,
    authorization: str | None = Header(default=None),
) -> dict[str, str]:
    authenticate(authorization)
    container = get_session_container(session_id)
    button = {"left": "1", "middle": "2", "right": "3"}[request.button]
    result = container.exec_run(
        ["xdotool", "mousemove", "--sync", str(request.x), str(request.y), "click", button],
        user="10001:10001",
        environment=desktop_environment(),
    )
    if result.exit_code != 0:
        raise HTTPException(status_code=503, detail="Could not send mouse input")
    return {"status": "sent"}


@app.post("/internal/sessions/{session_id}/input/move")
def send_mouse_move(
    session_id: str,
    request: MouseMoveInput,
    authorization: str | None = Header(default=None),
) -> dict[str, str]:
    authenticate(authorization)
    container = get_session_container(session_id)
    result = container.exec_run(
        ["xdotool", "mousemove", str(request.x), str(request.y)],
        user="10001:10001",
        environment=desktop_environment(),
    )
    if result.exit_code != 0:
        raise HTTPException(status_code=503, detail="Could not move mouse")
    return {"status": "sent"}


@app.post("/internal/sessions/{session_id}/input/button")
def send_mouse_button(
    session_id: str,
    request: MouseButtonInput,
    authorization: str | None = Header(default=None),
) -> dict[str, str]:
    authenticate(authorization)
    container = get_session_container(session_id)
    button = {"left": "1", "middle": "2", "right": "3"}[request.button]
    action = "mousedown" if request.action == "down" else "mouseup"
    result = container.exec_run(
        ["xdotool", "mousemove", str(request.x), str(request.y), action, button],
        user="10001:10001",
        environment=desktop_environment(),
    )
    if result.exit_code != 0:
        raise HTTPException(status_code=503, detail="Could not send mouse button")
    return {"status": "sent"}


@app.post("/internal/sessions/{session_id}/input/text")
def send_text(
    session_id: str,
    request: TextInput,
    authorization: str | None = Header(default=None),
) -> dict[str, str]:
    authenticate(authorization)
    if any(ord(char) < 32 or ord(char) == 127 for char in request.text):
        raise HTTPException(status_code=400, detail="Text contains unsupported control characters")
    container = get_session_container(session_id)
    result = container.exec_run(
        ["xdotool", "type", "--clearmodifiers", "--delay", "1", "--", request.text],
        user="10001:10001",
        environment=desktop_environment(),
    )
    if result.exit_code != 0:
        raise HTTPException(status_code=503, detail="Could not send keyboard text")
    return {"status": "sent"}


@app.post("/internal/sessions/{session_id}/input/key")
def send_key(
    session_id: str,
    request: KeyInput,
    authorization: str | None = Header(default=None),
) -> dict[str, str]:
    authenticate(authorization)
    container = get_session_container(session_id)
    result = container.exec_run(
        ["xdotool", "key", request.key],
        user="10001:10001",
        environment=desktop_environment(),
    )
    if result.exit_code != 0:
        raise HTTPException(status_code=503, detail="Could not send keyboard key")
    return {"status": "sent"}


@app.delete("/internal/sessions/{session_id}")
def delete_session(
    session_id: str,
    authorization: str | None = Header(default=None),
) -> dict[str, str]:
    authenticate(authorization)
    name = container_name(session_id)
    client = get_docker_client()
    try:
        container = client.containers.get(name)
        container.remove(force=True, v=True)
    except Exception as exc:
        raise HTTPException(status_code=404, detail="Session not found") from exc
    return {"id": session_id, "status": "deleted"}


# Register the Windows compatibility runner without changing the Debian route.
from app.wine import router as wine_router
app.include_router(wine_router)
