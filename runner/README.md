# Private Debian runner (phase 1)

This is a private service, not a public API. It must only be reachable from the
backend over a private network and must have a strong `RUNNER_INTERNAL_TOKEN`.

## Build images

Build the sandbox image used for each uploaded package:

```sh
docker build -t runeverything-deb-runner:dev -f runner/Dockerfile runner
```

Build the private runner API service:

```sh
docker build -t runeverything-runner-service:dev -f runner/service.Dockerfile runner
```

Run the API service with access to the Docker daemon:

```sh
docker run --rm --name runeverything-runner \
  --network <private-backend-network> \
  -e RUNNER_INTERNAL_TOKEN='<long-random-secret>' \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -p 127.0.0.1:8090:8000 \
  runeverything-runner-service:dev
```

The Docker socket is a highly privileged control interface. The runner must
never be exposed directly to the Internet, and its token must never be sent to
the browser. Only the trusted backend may call it.

## Current scope

- Authenticated internal endpoints for create, inspect and delete.
- One disposable container per upload.
- Package bytes are transferred with Docker's archive API; no host directory
  is mounted into the sandbox.
- Sandbox has no network, no published ports, dropped Linux capabilities,
  no-new-privileges, memory/CPU/PID limits and temporary filesystems.
- Package maintainer scripts execute only inside the disposable sandbox.
- Failed installs trigger forced container cleanup.

Phase 1 installs a Debian package in the isolated container and keeps the
container alive for inspection. It does **not** launch the desktop application,
proxy VNC/noVNC, or connect to the browser frontend yet. The API reports that
execution is unavailable until those parts are implemented and tested.

## Configuration

- `RUNNER_INTERNAL_TOKEN`: required bearer token.
- `RUNNER_IMAGE`: sandbox image name (default `runeverything-deb-runner:dev`).
- `RUNNER_MAX_PACKAGE_BYTES`: upload limit (default 512 MiB).
- `RUNNER_MEMORY_LIMIT`, `RUNNER_CPU_LIMIT`, `RUNNER_PIDS_LIMIT`: per-container resource limits.


## Session expiration

Every disposable container is labelled with its RunEverything session ID and creation time. The runner refuses new sessions when `RUNNER_MAX_ACTIVE_SESSIONS` is reached (default: 4), counting only currently running RunEverything containers.
The private endpoint `POST /internal/maintenance/cleanup` removes only RunEverything
containers older than `RUNNER_SESSION_TTL_SECONDS` (default: 3600 seconds; minimum:
60 seconds). It requires the same internal bearer token as session management.

Call this endpoint from a private scheduler (for example, a host cron job or an
orchestrator job) at a regular interval. Do not expose the maintenance endpoint to
the public internet. Cleanup is best-effort: the response reports removed session
IDs and individual cleanup failures so operators can monitor the runner.

## Virtual desktop and session controls

The sandbox image includes Xvfb, Openbox, ImageMagick, xdotool and GTK launch helpers. After a `.deb` installs, the runner starts a private 1280×800 virtual X display. GUI processes are started as the unprivileged `appuser` (UID 10001), while package installation is performed as root only inside the disposable container.

Private runner endpoints, all protected by `RUNNER_INTERNAL_TOKEN`:

- `GET /internal/sessions/{id}/applications`: enumerate `.desktop` launchers as data; it does not execute them.
- `POST /internal/sessions/{id}/launch` with `{"application_id":"..."}`: launches only an enumerated desktop ID using `gtk-launch` as `appuser`.
- `GET /internal/sessions/{id}/screen`: returns a no-store PNG screenshot of the virtual display.
- `POST /internal/sessions/{id}/input/click` with `{x,y,button}`: sends bounded mouse coordinates and a left/middle/right click.
- `POST /internal/sessions/{id}/input/text` with `{text}`: types at most 256 printable characters.
- `POST /internal/sessions/{id}/input/key` with `{key}`: accepts a strict keyboard shortcut allowlist.

The API and backend relay screenshots as PNG snapshots; this first implementation uses polling rather than VNC/WebRTC. No ports are published from session containers, and their Docker network remains `none`. Browser access is mediated by per-session capability tokens at the backend; the internal runner token is never sent to the browser. Do not make the runner API public.
