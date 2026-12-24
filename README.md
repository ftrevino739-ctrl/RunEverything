# RunEverything

Run desktop and mobile application packages from a browser.

The project is being built around isolated execution environments. The first target is Linux `.deb`, followed by Windows `.exe`, Android `.apk`, Apple `.ipa`, and macOS `.dmg` where compatible runtimes and platform licensing permit.

## Current status

- Public GitHub repository and GitHub Pages frontend are deployed.
- The backend accepts and inspects `.deb` uploads and issues one-time upload capabilities.
- The private runner installs `.deb` files inside disposable, network-isolated Docker containers with CPU, memory and process limits.
- Each session starts a virtual Xvfb/Openbox desktop; the runner can enumerate installed launchers, start them as an unprivileged user, capture PNG frames and accept bounded mouse/keyboard input.
- The backend exposes session-scoped capability-token endpoints for session state, app launch, PNG screen capture, input and stop. Internal runner credentials stay server-side.
- The first desktop transport is authenticated PNG snapshot polling, not a low-latency VNC/WebRTC stream. Frontend integration is still pending.
- Account authentication, per-user quotas, upload rate limits and production deployment hardening are not complete. Do not deploy unrestricted public execution yet.
- See [`docs/deb-runner-implementation.md`](docs/deb-runner-implementation.md) and [`docs/backend-api.md`](docs/backend-api.md) for current contracts and limits.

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