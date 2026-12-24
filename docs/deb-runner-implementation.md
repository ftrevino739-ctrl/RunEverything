# DEB runner: implementation contract

## Scope

The first executable format is Debian `.deb`. The browser remains a client: uploads and session controls go through the API, while the application runs in a disposable Linux container and its desktop is streamed to the browser. GitHub Pages hosts only static frontend assets; it cannot host this runner.

This document is an implementation contract, not a claim that execution is already available.

## Trust boundary

Treat every uploaded package as hostile code. A Debian package can run maintainer scripts during installation, so even `dpkg -i` is code execution. Never install, unpack with scripts enabled, or launch an upload on the API host.

The API must not receive the container-runtime socket. A separate runner service on a dedicated host should accept authenticated, narrowly scoped job requests. The runner service alone controls the container runtime and must not expose a general-purpose Docker/Podman API to the public internet.

## Per-session lifecycle

1. API validates the upload, size, checksum, and package metadata. Metadata inspection must not execute package scripts.
2. API creates a short-lived session record and passes an opaque package reference to the private runner service.
3. Runner creates one fresh container for that session. The uploaded package is mounted read-only at a fixed path; no host directories, credentials, runtime sockets, or user home directories are mounted.
4. Container installs the package inside its own disposable filesystem. Package maintainer scripts therefore run only inside this sandbox.
5. Runner starts a virtual X display and a window manager, then exposes the display through an authenticated browser-streaming gateway.
6. Browser receives a short-lived session token. It never receives runner-host credentials or direct access to the container runtime.
7. Stop, disconnect timeout, quota exhaustion, or session TTL expiry destroys the container and temporary files.

## Minimum container restrictions

- One container per session; never reuse a container between users.
- No privileged mode, host PID/IPC/network namespaces, devices, or host filesystem mounts.
- Drop Linux capabilities; enable `no-new-privileges`; retain the runtime's default seccomp profile and add AppArmor/SELinux confinement where available.
- Network disabled by default (`--network none`). Any future network access must be an explicit policy with DNS and destination controls.
- Enforce CPU, memory, process-count, disk, and wall-clock limits at the runtime, not only in application code.
- Use a non-root account to launch the desktop application after package installation. Installation itself may require root inside the container; the container remains disposable and restricted.
- Keep the root filesystem ephemeral. Mount the package read-only and use bounded temporary storage.
- Do not publish raw VNC. Put the browser gateway behind TLS and short-lived, session-scoped authorization.

## Launch selection

Do not execute a filename, desktop-entry `Exec` value, or user-supplied command by concatenating it into a shell string. Inspect desktop entries as data, parse arguments and desktop field codes according to the Desktop Entry specification, and pass an argument vector to the process launcher. Reject unsupported shell constructs and packages without a supported launch target rather than guessing.

## API and deployment requirements

- Keep the upload API and runner on private networking; only the frontend-facing API and authenticated streaming gateway are public.
- Replace development CORS settings with an explicit origin allowlist before public deployment.
- Authenticate upload, session creation, stream access, and stop operations. Apply per-user quotas and rate limits.
- Record session lifecycle events without logging package contents, secrets, or stream tokens.
- Scan uploads where practical, but do not treat scanning as a substitute for isolation.
- Run the runner host with automatic security updates, monitoring, and a documented cleanup/recovery procedure.

## Acceptance tests before enabling Run

- A harmless test `.deb` installs and launches only inside a fresh restricted container.
- A package with a failing or long-running maintainer script cannot affect the API host and is stopped by timeout/resource limits.
- Two sessions have separate filesystems, processes, display endpoints, and tokens.
- Network access from a session fails by default.
- Expired/stopped sessions destroy their container and temporary storage.
- A client cannot connect to another user's stream by changing a session ID.
- The API remains responsive if the runner is unavailable or rejects a job.

## Current status

The current API accepts and inspects `.deb` uploads only. It does not install or execute packages, create sessions, or stream a desktop. Do not enable an execution button until the runner lifecycle and acceptance tests above are implemented.