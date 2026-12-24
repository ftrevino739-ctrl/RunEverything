# Backend API boundary

The API accepts and inspects `.deb` uploads as untrusted data. It also has an authenticated, server-to-server proxy for creating, querying, and deleting sessions through the private runner. The proxy is not a browser API: its internal bearer token must never be placed in frontend code.

## Configuration

- `RUNEVERYTHING_UPLOAD_DIR`: upload storage directory (default: `backend/uploads`).
- `RUNEVERYTHING_MAX_UPLOAD_BYTES`: maximum upload size (default: 512 MiB).
- `RUNEVERYTHING_ALLOWED_ORIGINS`: comma-separated browser origins allowed by CORS. Defaults to localhost development origins; set the exact production frontend origin when deploying the API.
- `RUNEVERYTHING_INTERNAL_TOKEN`: secret required by the API's `/internal/sessions` proxy routes.
- `RUNEVERYTHING_RUNNER_URL`: private base URL of the runner service; it must not be a public browser endpoint.
- `RUNEVERYTHING_RUNNER_TOKEN`: separate bearer token used by the API when calling the runner.

The internal API token and runner token are separate secrets. Store them only in server-side environment configuration or a secret manager. Do not expose them through GitHub Pages, JavaScript, HTML, build-time public variables, or browser storage.

CORS is not authentication. The current browser upload endpoint does not provide user identity, quotas, or rate limiting. Do not expose unrestricted uploads or enable public session creation until user authentication, per-user quotas, rate limiting, private runner networking, and short-lived stream authorization are deployed.

## Upload handling

Uploads are streamed to an opaque UUID filename, size-limited while receiving, and SHA-256 hashed. Metadata is read with `dpkg-deb --field`; package maintainer scripts and application binaries are not run. Invalid packages are deleted after inspection fails.

## Private runner proxy

- `POST /internal/sessions` accepts a JSON `file_id` for a previously inspected upload and forwards the package to the configured private runner.
- `GET /internal/sessions/{session_id}` retrieves the runner's session state.
- `DELETE /internal/sessions/{session_id}` stops and removes the runner session.
- All three routes require `Authorization: Bearer <RUNEVERYTHING_INTERNAL_TOKEN>`.
- The API uses `RUNEVERYTHING_RUNNER_TOKEN` for the runner's own bearer authentication.
- The staged upload is removed after the runner confirms successful installation.

These routes only connect installation and container lifecycle. The runner still does not launch the installed GUI application or stream its desktop to the browser. Keep the execution UI disabled until the browser gateway, user authentication, session ownership checks, and cleanup lifecycle are deployed.

The API host still parses untrusted archive metadata, so keep the host patched. All installation and application execution must remain inside the disposable runner described in `deb-runner-implementation.md`.
