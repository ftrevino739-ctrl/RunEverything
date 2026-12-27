"""Windows executable compatibility runner using one Wine prefix per disposable container."""
from __future__ import annotations

import io
import os
import tarfile
import uuid
from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, Header, HTTPException, UploadFile

from app import main

router = APIRouter()


@router.post("/internal/sessions/exe", status_code=201)
async def create_exe_session(
    file: UploadFile = File(...),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    main.authenticate(authorization)
    filename = Path(file.filename or "program.exe").name
    if Path(filename).suffix.lower() != ".exe":
        raise HTTPException(status_code=415, detail="Only .exe files are supported by the Wine runner")

    size = 0
    while chunk := await file.read(1024 * 1024):
        size += len(chunk)
        if size > main.MAX_PACKAGE_BYTES:
            await file.close()
            raise HTTPException(status_code=413, detail="Executable exceeds the runner upload limit")
    if size == 0:
        await file.close()
        raise HTTPException(status_code=400, detail="Uploaded executable is empty")

    session_id = uuid.uuid4().hex
    name = main.container_name(session_id)
    client = main.get_docker_client()
    try:
        active = client.containers.list(filters={"label": ["app=runeverything", "runeverything.disposable=true"]})
    except Exception as exc:
        raise HTTPException(status_code=503, detail="Could not check active runner capacity") from exc
    if len(active) >= main.MAX_ACTIVE_SESSIONS:
        raise HTTPException(status_code=429, detail="Runner session capacity has been reached")

    container = None
    exe_image = os.getenv("RUNNER_EXE_IMAGE", "runeverything-exe-runner:dev")
    try:
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode="w") as tar:
            file.file.seek(0)
            info = tarfile.TarInfo("program.exe")
            info.size = size
            info.mode = 0o500
            info.uid = 10001
            info.gid = 10001
            tar.addfile(info, file.file)
        container = client.containers.create(
            image=exe_image,
            name=name,
            command=["/bin/sh", "-lc", "while :; do sleep 3600; done"],
            detach=True,
            user="0:0",
            network_mode="none",
            mem_limit=main.MEMORY_LIMIT,
            nano_cpus=int(main.CPU_LIMIT * 1_000_000_000),
            pids_limit=main.PIDS_LIMIT,
            cap_drop=["ALL"],
            cap_add=["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID"],
            security_opt=["no-new-privileges:true"],
            tmpfs={
                "/tmp": "rw,nosuid,nodev,size=256m",
                "/run": "rw,nosuid,nodev,size=64m",
                "/var/tmp": "rw,nosuid,nodev,size=64m",
            },
            labels={
                "app": "runeverything",
                "runeverything.session": session_id,
                "runeverything.disposable": "true",
                "runeverything.format": "exe",
            },
        )
        container.start()
        if not container.put_archive("/home/appuser/Downloads", archive.getvalue()):
            raise RuntimeError("Could not transfer executable into isolated container")
        staged = container.exec_run(["test", "-s", "/home/appuser/Downloads/program.exe"], user="0:0")
        if staged.exit_code != 0:
            raise RuntimeError("Executable transfer did not complete")
        main.start_virtual_desktop(container)
        prefix_env = {
            **main.desktop_environment(),
            "WINEPREFIX": "/home/appuser/.wine",
            "WINEARCH": "win64",
            "WINEDEBUG": "-all",
        }
        init = container.exec_run(
            ["timeout", "90s", "wineboot", "--init"],
            user="10001:10001",
            environment=prefix_env,
            demux=True,
        )
        if init.exit_code != 0:
            detail = main.command_output(init).decode("utf-8", errors="replace")[-1800:]
            if "socket : Function not implemented" in detail or "socket: Function not implemented" in detail:
                trace = container.exec_run(
                    [
                        "/bin/sh", "-lc",
                        "id; grep -E '^(CapEff|NoNewPrivs|Seccomp|Seccomp_filters):' /proc/self/status; "
                        "printf '\\n--- process and ABI ---\\n'; uname -m; dpkg --print-architecture; "
                        "dpkg --print-foreign-architectures; "
                        "for binary in wineboot wine wineserver; do path=$(command -v $binary 2>/dev/null || true); "
                        "if [ -n $path ]; then file $path; fi; done; "
                        "printf '\\n--- resolved Wine binaries ---\\n'; "
                        "for binary in wineboot wine wineserver; do path=$(command -v $binary 2>/dev/null || true); "
                        "if [ -n $path ]; then resolved=$(readlink -f $path); ls -l $path $resolved; file $resolved; fi; done; "
                        "set +e; timeout 30s strace -f -qq -tt -s 128 -yy "
                        "-e trace=%network,%process,prctl,seccomp "
                        "-o /tmp/runeverything-wineboot.strace wineboot --init "
                        ">/tmp/runeverything-wineboot.stdout 2>&1; trace_rc=$?; set -e; "
                        "printf '\\n--- strace exit code: %s ---\\n' $trace_rc; "
                        "printf '\\n--- socket failures and process creation ---\\n'; "
                        "grep -E 'ENOSYS|socket\\(|socketpair\\(|socketcall|execve\\(|clone|fork|vfork|seccomp|prctl' "
                        "/tmp/runeverything-wineboot.strace 2>/dev/null | tail -n 160 || true; "
                        "printf '\\n--- strace stderr / wine stdout ---\\n'; "
                        "cat /tmp/runeverything-wineboot.stdout 2>/dev/null; "
                        "printf '\\n--- raw trace tail ---\\n'; "
                        "tail -n 40 /tmp/runeverything-wineboot.strace 2>/dev/null",
                    ],
                    user="10001:10001",
                    environment=prefix_env,
                    demux=True,
                )
                trace_output = main.command_output(trace).decode("utf-8", errors="replace")[-9000:]
                detail += (
                    "\nWine reported a socket syscall failure. The cause is not established; "
                    "the trace below is collected with seccomp still enabled. Do not use seccomp=unconfined."
                    f"\nSyscall trace:\n{trace_output}"
                )
            suffix = f": {detail}" if detail else ""
            raise HTTPException(
                status_code=422,
                detail=f"Wine could not initialize a clean per-session Windows prefix{suffix}",
            )
        desktop = """[Desktop Entry]
Type=Application
Name=Uploaded Windows application (Wine)
Exec=wine /home/appuser/Downloads/program.exe
Terminal=false
Categories=Utility;
"""
        container.exec_run(
            ["/bin/sh", "-lc", "mkdir -p /home/appuser/.local/share/applications && cat > /home/appuser/.local/share/applications/runeverything-exe.desktop <<'EOF'\n" + desktop + "EOF\nchown -R 10001:10001 /home/appuser/.local"],
            user="0:0",
        )
        return {
            "id": session_id,
            "status": "ready",
            "format": "exe",
            "runtime": "wine",
            "container": "isolated",
            "desktop": {
                "available": True,
                "mode": "authenticated-png-snapshots",
                "width": main.DESKTOP_WIDTH,
                "height": main.DESKTOP_HEIGHT,
                "input": True,
            },
            "compatibility": "Wine is a compatibility layer, not Windows. Some installers and applications may not work.",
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
        raise HTTPException(status_code=503, detail="Could not create isolated Wine session") from exc
    finally:
        await file.close()
