# Backend API boundary

The API accepts and inspects .deb uploads as untrusted data. It does not install or launch packages and does not create runner sessions.

## Configuration

- RUNEVERYTHING_UPLOAD_DIR: upload storage directory (default: backend/uploads).
- RUNEVERYTHING_MAX_UPLOAD_BYTES: maximum upload size (default: 512 MiB).
- RUNEVERYTHING_ALLOWED_ORIGINS: comma-separated browser origins allowed by CORS. Defaults to localhost development origins; set the exact production frontend origin when deploying the API.

CORS is not authentication. Before exposing the API publicly, add user authentication, quotas, rate limiting, private runner networking, and short-lived stream authorization.

## Upload handling

Uploads are streamed to an opaque UUID filename, size-limited while receiving, and SHA-256 hashed. Metadata is read with dpkg-deb --field; package maintainer scripts and application binaries are not run. Invalid packages are deleted after inspection fails.

The API host still parses untrusted archive metadata, so keep the host patched and treat this endpoint as an upload/inspection milestone only. All installation and application execution must move to a separately managed disposable runner as specified in deb-runner-implementation.md.
