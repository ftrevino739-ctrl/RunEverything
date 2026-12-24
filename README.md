# RunEverything

Run desktop and mobile application packages from a browser.

The project is being built around isolated execution environments. The first target is Linux `.deb`, followed by Windows `.exe`, Android `.apk`, Apple `.ipa`, and macOS `.dmg` where compatible runtimes and platform licensing permit.

## Current status

- Public GitHub repository and GitHub Pages frontend are deployed.
- The first backend milestone accepts and inspects Debian package uploads.
- Uploaded packages are treated as untrusted data. The API does not install or execute them.
- Browser-based execution, disposable runner sessions, and desktop streaming are not implemented yet.
- The `.deb` runner's security boundary and acceptance criteria are documented in [`docs/deb-runner-implementation.md`](docs/deb-runner-implementation.md).

## Development

Requirements: Python 3.11+, `dpkg-deb` (from `dpkg`), and a modern browser.

```bash
cd backend
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload
```

Open `frontend/index.html` in a browser. Set `window.RUNEVERYTHING_API_URL` in `frontend/app.js` if the API is hosted somewhere other than `http://127.0.0.1:8000`.

## Security

Never execute an uploaded package on the API host. Debian maintainer scripts can execute code during installation. Any future execution must happen in a fresh, disposable, resource-limited sandbox with no host mounts, no privileged mode, and networking disabled by default. See [`docs/architecture.md`](docs/architecture.md) and [`docs/deb-runner-implementation.md`](docs/deb-runner-implementation.md).