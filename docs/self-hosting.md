# Self-hosting RunEverything

This Compose deployment runs the API and private runner on one Docker host. It is a **self-hosted development/beta deployment**, not a public multi-user service.

## Prerequisites

- Linux host with Docker Engine and Docker Compose v2.
- At least 4 GB RAM recommended; each active desktop has a configurable memory limit.
- A TLS reverse proxy and a domain name if the browser is not on the same machine.
- The Docker daemon is used by the runner to create disposable containers.

## Configure

```bash
cp .env.example .env
```

Generate two independent secrets (do not reuse them):

```bash
openssl rand -hex 32
openssl rand -hex 32
```

Put the first in `RUNEVERYTHING_INTERNAL_TOKEN`, the second in `RUNEVERYTHING_RUNNER_TOKEN`. Set `RUNEVERYTHING_ALLOWED_ORIGINS` to the exact HTTPS origin serving the frontend (for example `https://your-domain.example`). Never use `*`.

Build both runner images and start the services:

```bash
docker compose --profile build-only build sandbox-image exe-sandbox-image
docker compose build runner api
docker compose up -d runner api cleanup
docker compose ps
```

The cleanup sidecar calls the authenticated maintenance endpoint every five minutes to remove expired containers, session tokens and abandoned uploads. The API is bound to `127.0.0.1:8000` by default. Put a TLS reverse proxy in front of it and proxy requests to that loopback address. Set the frontend's **Servidor de ejecución** field to the public HTTPS API origin. The runner service has no published port and lives on an internal Docker network.

## Security boundary

- The runner service mounts `/var/run/docker.sock`. Access to the Docker socket is effectively host-root access. Keep this service private, restrict host access, and never expose its API or socket to browsers or the public network.
- Only the runner service should receive the Docker socket. The API does not mount it.
- Session containers use `network_mode=none`, no host mounts, no published ports, resource limits, and are removed when stopped or expired.
- The API has capability tokens for uploads and individual sessions, but **does not yet provide user accounts, identity, per-user quotas, billing, or robust abuse prevention**. Anonymous users who can reach the upload endpoint can request sandbox sessions up to the global capacity. Do not open this deployment to unrestricted public traffic.
- Add reverse-proxy request-size limits, rate limits, authentication, monitoring, backup/retention policies, and host-level disk quotas before a public launch.
- Keep `.env` private. Never put either internal token in GitHub Pages, JavaScript, HTML, or browser storage.

## Smoke checks

```bash
curl -fsS http://127.0.0.1:8000/api/health
docker compose logs --tail=100 api runner
```

The health response should report `execution: session-gateway`. The runner itself is not publicly addressable. To verify the browser flow, open the GitHub Pages site, enter the API HTTPS origin, upload a trusted Debian package, start the session, launch an installed desktop app, and stop the session.

## Current supported format

Linux `.deb` packages run in the Debian sandbox. Windows `.exe` files run in a separate Wine image and a fresh Wine prefix per disposable session. Wine is a compatibility layer, not Windows: kernel drivers, anti-cheat, some .NET components, DRM, launchers and applications requiring Windows-specific services may fail. Sessions have no network by default. `.apk`, `.ipa`, and `.dmg` are not supported.
