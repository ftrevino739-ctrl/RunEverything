# RunEverything

Run desktop and mobile application packages from a browser.

The project is being built around isolated execution environments. The first target is Linux `.deb` packages, followed by Windows `.exe`, Android `.apk`, Apple `.ipa` and macOS `.dmg`.

## Current status

- Public repository initialized.
- First implementation: upload and inspect Debian packages.
- Execution is not enabled yet. Uploaded packages are inspected as data; their install scripts and applications are not executed by the API.
- Next milestone: a disposable Linux runner with a streamed desktop session.

## Development

Requirements: Python 3.11+, `dpkg-deb` (from `dpkg`), and a modern browser.

```bash
cd backend
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload
```

Open `frontend/index.html` in a browser. Change `API_BASE` in `frontend/app.js` if the backend is not at `http://127.0.0.1:8000`.

## Security

Never execute an uploaded package on the API host. The execution service must use disposable, resource-limited sandboxes with no host mounts, no privileged mode, restricted networking, and per-session cleanup. Treat every uploaded file as untrusted.
