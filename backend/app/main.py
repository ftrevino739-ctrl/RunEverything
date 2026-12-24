from __future__ import annotations

import hashlib
import hmac
import os
import re
import subprocess
import uuid
from pathlib import Path
from typing import Any

import httpx
from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from pydantic import BaseModel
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
            "reason": "Private runner sessions are available to authenticated server components; browser launch and desktop streaming are not enabled.",
        },
    }


class SessionRequest(BaseModel):
    file_id: str


def authenticate_internal(authorization: str | None) -> None:
    expected = os.getenv("RUNEVERYTHING_INTERNAL_TOKEN", "")
    supplied = authorization.removeprefix("Bearer ").strip() if authorization else ""
    if not expected or not hmac.compare_digest(supplied, expected):
        raise HTTPException(status_code=401, detail="Invalid internal credentials")


def runner_config() -> tuple[str, str]:
    base_url = os.getenv("RUNEVERYTHING_RUNNER_URL", "").rstrip("/")
    token = os.getenv("RUNEVERYTHING_RUNNER_TOKEN", "")
    if not base_url or not token:
        raise HTTPException(status_code=503, detail="Private runner is not configured")
    return base_url, token


@app.post("/internal/sessions", status_code=201)
async def create_runner_session(
    request: SessionRequest,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    authenticate_internal(authorization)
    if not FILE_ID.fullmatch(request.file_id):
        raise HTTPException(status_code=400, detail="Invalid file ID")
    package_path = UPLOAD_DIR / f"{request.file_id}.deb"
    if not package_path.is_file():
        raise HTTPException(status_code=404, detail="Uploaded package not found")
    base_url, runner_token = runner_config()
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(180.0, connect=5.0)) as client:
            with package_path.open("rb") as package:
                response = await client.post(
                    f"{base_url}/internal/sessions",
                    headers={"Authorization": f"Bearer {runner_token}"},
                    files={"file": (package_path.name, package, "application/vnd.debian.binary-package")},
                )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=503, detail="Private runner could not be reached") from exc
    if response.status_code >= 400:
        detail = "Private runner rejected the package"
        try:
            detail = str(response.json().get("detail", detail))[:1000]
        except (ValueError, AttributeError):
            pass
        raise HTTPException(status_code=response.status_code, detail=detail)
    package_path.unlink(missing_ok=True)
    return response.json()


@app.get("/internal/sessions/{session_id}")
async def get_runner_session(
    session_id: str,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    authenticate_internal(authorization)
    if not FILE_ID.fullmatch(session_id):
        raise HTTPException(status_code=400, detail="Invalid session ID")
    base_url, runner_token = runner_config()
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(15.0, connect=5.0)) as client:
            response = await client.get(
                f"{base_url}/internal/sessions/{session_id}",
                headers={"Authorization": f"Bearer {runner_token}"},
            )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=503, detail="Private runner could not be reached") from exc
    if response.status_code >= 400:
        raise HTTPException(status_code=response.status_code, detail="Runner session was not found")
    return response.json()


@app.delete("/internal/sessions/{session_id}")
async def delete_runner_session(
    session_id: str,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    authenticate_internal(authorization)
    if not FILE_ID.fullmatch(session_id):
        raise HTTPException(status_code=400, detail="Invalid session ID")
    base_url, runner_token = runner_config()
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(15.0, connect=5.0)) as client:
            response = await client.delete(
                f"{base_url}/internal/sessions/{session_id}",
                headers={"Authorization": f"Bearer {runner_token}"},
            )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=503, detail="Private runner could not be reached") from exc
    if response.status_code >= 400:
        raise HTTPException(status_code=response.status_code, detail="Runner session was not found")
    return response.json()


@app.delete("/api/files/{file_id}")
def delete_file(file_id: str) -> dict[str, str]:
    if not FILE_ID.fullmatch(file_id):
        raise HTTPException(status_code=400, detail="Invalid file ID")
    path = UPLOAD_DIR / f"{file_id}.deb"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="File not found")
    path.unlink()
    return {"status": "deleted"}
