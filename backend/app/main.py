from __future__ import annotations

import os
import re
import subprocess
import uuid
from pathlib import Path

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware

APP_DIR = Path(__file__).resolve().parent
UPLOAD_DIR = Path(os.environ.get("RUNEVERYTHING_UPLOAD_DIR", APP_DIR.parent / "uploads"))
MAX_UPLOAD_BYTES = int(os.environ.get("RUNEVERYTHING_MAX_UPLOAD_BYTES", 512 * 1024 * 1024))
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="RunEverything API", version="0.1.0")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["GET", "POST", "DELETE"], allow_headers=["*"])


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok", "service": "RunEverything API"}


def read_deb_metadata(path: Path) -> dict[str, str]:
    fields = ["Package", "Version", "Architecture", "Maintainer", "Installed-Size", "Depends", "Description"]
    try:
        result = subprocess.run(["dpkg-deb", "--field", str(path), *fields], capture_output=True, text=True, timeout=15, check=False)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail="dpkg-deb is not installed on the API host") from exc
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(status_code=422, detail="Package inspection timed out") from exc
    if result.returncode != 0:
        raise HTTPException(status_code=422, detail="The uploaded file is not a readable Debian package")
    metadata: dict[str, str] = {}
    current_key: str | None = None
    for line in result.stdout.splitlines():
        if line[:1].isspace() and current_key:
            metadata[current_key] += "\n" + line.strip()
        elif ": " in line:
            key, value = line.split(": ", 1)
            if key in fields:
                metadata[key] = value
                current_key = key
    return metadata


@app.post("/api/files/deb")
async def upload_deb(file: UploadFile = File(...)) -> dict:
    filename = Path(file.filename or "package.deb").name
    if Path(filename).suffix.lower() != ".deb":
        raise HTTPException(status_code=415, detail="This first version accepts .deb files only")
    file_id = uuid.uuid4().hex
    destination = UPLOAD_DIR / f"{file_id}.deb"
    total = 0
    try:
        with destination.open("xb") as output:
            while chunk := await file.read(1024 * 1024):
                total += len(chunk)
                if total > MAX_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail="Package exceeds the upload limit")
                output.write(chunk)
    except Exception:
        destination.unlink(missing_ok=True)
        raise
    finally:
        await file.close()
    if total == 0:
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="The uploaded file is empty")
    try:
        metadata = read_deb_metadata(destination)
    except Exception:
        destination.unlink(missing_ok=True)
        raise
    if not re.fullmatch(r"[a-z0-9][a-z0-9+.-]+", metadata.get("Package", "")):
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=422, detail="Package metadata is missing or invalid")
    return {"id": file_id, "filename": filename, "size": total, "format": "deb", "metadata": metadata, "execution": {"available": False, "reason": "The isolated Linux runner is not implemented yet."}}


@app.delete("/api/files/{file_id}")
def delete_file(file_id: str) -> dict[str, str]:
    if not re.fullmatch(r"[a-f0-9]{32}", file_id):
        raise HTTPException(status_code=400, detail="Invalid file ID")
    path = UPLOAD_DIR / f"{file_id}.deb"
    if not path.exists():
        raise HTTPException(status_code=404, detail="File not found")
    path.unlink()
    return {"status": "deleted"}
