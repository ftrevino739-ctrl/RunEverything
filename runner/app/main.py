"""Private Linux package runner.

This service is intended for a private network only. It never executes uploaded
packages on the runner host; package installation happens inside a disposable
Docker container with no network, no host mounts and strict resource limits.
"""

from __future__ import annotations

import hmac
import os
import re
import tarfile
import tempfile
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Header, HTTPException, UploadFile

SESSION_ID = re.compile(r"^[a-f0-9]{32}$")
MAX_PACKAGE_BYTES = int(os.getenv("RUNNER_MAX_PACKAGE_BYTES", str(512 * 1024 * 1024)))
RUNNER_IMAGE = os.getenv("RUNNER_IMAGE", "runeverything-deb-runner:dev")
MEMORY_LIMIT = os.getenv("RUNNER_MEMORY_LIMIT", "1g")
CPU_LIMIT = float(os.getenv("RUNNER_CPU_LIMIT", "1.0"))
PIDS_LIMIT = int(os.getenv("RUNNER_PIDS_LIMIT", "256"))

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


def _package_archive(upload: UploadFile, size: int):
    archive = tempfile.TemporaryFile()
    with tarfile.open(fileobj=archive, mode="w") as tar:
        upload.file.seek(0)
        info = tarfile.TarInfo("package.deb")
        info.size = size
        info.mode = 0o400
        tar.addfile(info, upload.file)
    archive.seek(0)
    return archive


@app.get("/internal/health")
def health() -> dict[str, Any]:
    try:
        get_docker_client()
    except HTTPException:
        return {"status": "degraded", "runtime": "unavailable"}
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
    container = None
    archive = None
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
        if not container.put_archive("/tmp", archive):
            raise RuntimeError("Could not transfer package into isolated container")
        result = container.exec_run(["dpkg", "-i", "/tmp/package.deb"], demux=True)
        if result.exit_code != 0:
            output = result.output or b""
            if isinstance(output, tuple):
                output = b"\n".join(part for part in output if part)
            detail = output.decode("utf-8", errors="replace")[-4000:] if isinstance(output, bytes) else str(output)[-4000:]
            raise HTTPException(status_code=422, detail=f"Package installation failed inside sandbox: {detail}")
        return {
            "id": session_id,
            "status": "installed",
            "format": "deb",
            "container": "isolated",
            "execution": {"available": False, "reason": "Desktop launch and browser streaming are not connected yet."},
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
        if archive is not None:
            archive.close()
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
