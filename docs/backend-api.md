# Backend API boundary

The browser-facing API accepts `.deb`, `.exe` and `.ipa` uploads. IPA files are validated and can be handed to a locally hosted SiLike page through a one-time capability; IPA is not yet managed as a persistent RunEverything desktop session. Existing `.deb`/`.exe` sessions use unguessable capability tokens. A separate server-to-server proxy communicates with the private runner. The runner's internal bearer token is never included in frontend responses.

## Configuration

- `RUNEVERYTHING_UPLOAD_DIR`: upload and token-digest storage directory (default: `backend/uploads`).
- `RUNEVERYTHING_SILIKE_ASSETS_DIR`: local SiLike shell/runtime asset directory (default: `local-runtime/silike` in source development; Docker Compose mounts it at `/opt/runeverything/silike`).
- `RUNEVERYTHING_MAX_UPLOAD_BYTES`: maximum upload size (default: 512 MiB).
- `RUNEVERYTHING_ALLOWED_ORIGINS`: comma-separated browser origins allowed by CORS. Set the exact production frontend origin.
- `RUNEVERYTHING_INTERNAL_TOKEN`: secret required by the API's private session proxy.
- `RUNEVERYTHING_RUNNER_URL`: private runner base URL; never a public browser endpoint.
- `RUNEVERYTHING_RUNNER_TOKEN`: independent bearer token used by the API when calling the runner.

Internal API and runner tokens belong only in server-side environment configuration or a secret manager. Never place them in GitHub Pages, JavaScript, HTML, build-time public variables, or browser storage.

## Upload and capability flow

1. `POST /api/files/deb` streams and validates the `.deb`, computes SHA-256 and inspects metadata without running package scripts. `POST /api/files/exe` stages a Windows executable for the private Wine runner. Both return a one-time `upload_token`; only its SHA-256 digest is stored in a mode-0600 sidecar file.
2. `POST /api/files/ipa` streams an IPA, enforces the upload limit, computes SHA-256, and inspects the ZIP structure and `Payload/*.app/Info.plist` without extracting or executing files. It rejects unsafe paths, duplicate normalized paths, symlinks, encrypted ZIP entries, suspicious compression ratios and oversized expanded archives. The response includes basic bundle metadata and a one-time upload capability.
3. `GET /api/files/{id}/ipa` accepts that upload capability as a Bearer token, consumes it, and streams the IPA to the same-origin local SiLike page. The staged file is removed after the response is sent. This is a local browser handoff, not a remote upload or a Docker runner session.
4. The local host serves the shell at `/ios-runtime/`, injects the IPA bridge, and applies COOP/COEP/CORP. `GET /api/ios/runtime/health` reports whether the required local shell, runtime and system-image directories are present. The runtime assets must be supplied locally under `local-runtime/silike`; they are not bundled in this repository.
5. `POST /api/sessions` accepts `{file_id, upload_token}`. It verifies the upload capability, sends the package to the private runner, and returns a new `session_token` with the runner session ID. The staged upload and upload token are removed after the runner accepts the package.
6. The browser sends `Authorization: Bearer <session_token>` for that session's operations. The backend stores only a SHA-256 digest of the token, and revokes it when the session is stopped.

Session endpoints (currently for `.deb` and `.exe`; IPA is not session-enabled):

- `GET /api/sessions/{id}`: session state.
- `GET /api/sessions/{id}/applications`: installed desktop launchers.
- `POST /api/sessions/{id}/launch` with `{application_id}`: launch one enumerated application.
- `GET /api/sessions/{id}/screen`: no-store PNG screenshot for the virtual desktop.
- `POST /api/sessions/{id}/input/click`, `/input/text`, `/input/key`: bounded mouse and allowlisted keyboard input.
- `DELETE /api/sessions/{id}`: stop the container and revoke its session token.
- `POST /internal/maintenance/cleanup`: authenticated scheduler endpoint; delegates TTL cleanup to the runner, removes the corresponding session-token digests, and deletes abandoned uploads older than `RUNEVERYTHING_UPLOAD_TTL_SECONDS` (default 3600 seconds).

## Limits before public deployment

Capability tokens are bearer secrets, not user identity. The current upload endpoint does not yet provide account authentication, per-user quotas, rate limiting, or abuse detection. Do not expose unrestricted uploads or long-running sessions to the public internet until those controls are deployed. Configure strict CORS, TLS, upload quotas, concurrency limits, retention policy, and monitoring. The first desktop transport is PNG snapshot polling; it is not a low-latency VNC/WebRTC stream.
