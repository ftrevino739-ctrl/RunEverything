from __future__ import annotations

import hashlib
import os
import re
import subprocess
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware

APP_DIR = Path(__file__).resolve().parent
UPLOAD_DIR = Path(os.environ.get("RUNEVERYTHING_UPLOAD_DIR", APP_DIR.parent / "uploads"))
MAX_UPLOAD_BYTES = int(os.environ.get("RUNEVERYTHING_MAX_UPLOAD_BYTES", 512 * 1024 * 1024))
PACKAGE_NAME = re.compile(r"^[a-z0-9][a-z0-9+.-]+$")
FILE_ID = re.compile(r"^[a-f0-9]{32}$")
DEB_FIELDS = (
    "Package", "Version", "Architecture", "Maintainer",
    "Installed-Size", "Depends", "Description",
)

UPLOAD_DIR.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="RunEverything API", version="0.2.0")

allowed_origins = [
    origin.strip()
    for origin in os.environ.get(
        "RUNEVERYTHING_ALLOWED_ORIGINS",
        "http://localhost:8000,http://127.0.0.1:8000",
    ).split(",")
    if origin.strip()
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "DELETE"],
    allow_headers=["Content-Type", "Authorization"],
)


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok", "service": "RunEverything API", "execution": "disabled"}


def parse_deb_metadata(output: str) -> dict[str, str]:
    """Parse dpkg-deb control output without evaluating package content."""
    metadata: dict[str, str] = {}
    current_key: str | None = None
    for line in output.splitlines():
        if line[:1].isspace() and current_key:
            metadata[current_key] += "\n" + line.strip()
        elif ": " in line:
            key, value = line.split(": ", 1)
            if key in DEB_FIELDS:
                metadata[key] = value
                current_key = key
            else:
                current_key = None
        else:
            current_key = None
    return metadata


def read_deb_metadata(path: Path) -> dict[str, str]:
    try:
        result = subprocess.run(
            ["dpkg-deb", "--field", str(path), *DEB_FIELDS],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail="dpkg-deb is not installed on the API host") from exc
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(status_code=422, detail="Package inspection timed out") from exc

    if result.returncode != 0:
        raise HTTPException(status_code=422, detail="The uploaded file is not a readable Debian package")

    metadata = parse_deb_metadata(result.stdout)
    if not PACKAGE_NAME.fullmatch(metadata.get("Package", "")):
        raise HTTPException(status_code=422, detail="Package metadata is missing or invalid")
    return metadata


@app.post("/api/files/deb")
async def upload_deb(file: UploadFile = File(...)) -> dict[str, Any]:
    filename = Path(file.filename or "package.deb").name
    if Path(filename).suffix.lower() != ".deb":
        raise HTTPException(status_code=415, detail="This version accepts .deb files only")

    file_id = uuid.uuid4().hex
    destination = UPLOAD_DIR / f"{file_id}.deb"
    total = 0
    digest = hashlib.sha256()

    try:
        with destination.open("xb") as output:
            while chunk := await file.read(1024 * 1024):
                total += len(chunk)
                if total > MAX_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail="Package exceeds the upload limit")
                digest.update(chunk)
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

    return {
        "id": file_id,
        "filename": filename,
        "size": total,
        "sha256": digest.hexdigest(),
        "format": "deb",
        "metadata": metadata,
        "execution": {
            "available": False,
            "reason": "The isolated Linux runner is not implemented yet.",
        },
    }


@app.delete("/api/files/{file_id}")
def delete_file(file_id: str) -> dict[str, str]:
    if not FILE_ID.fullmatch(file_id):
        raise HTTPException(status_code=400, detail="Invalid file ID")
    path = UPLOAD_DIR / f"{file_id}.deb"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="File not found")
    path.unlink()
    return {"status": "deleted"}
