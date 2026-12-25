# Architecture

## Goal

A user uploads an application package, selects **Run**, and interacts with the application in a browser tab. The browser is a client; execution happens in a separate, disposable environment.

## Format plan

| Format | Runtime direction | Notes |
|---|---|---|
| DEB | Linux container + virtual display | First target. Package metadata and upload are implemented first. |
| EXE | Windows VM or compatible isolated runtime | Compatibility varies by application. |
| APK | Android Emulator (QEMU) on the local host | Safe upload and binary-manifest inspection are implemented; isolated AVD, ADB lifecycle, display/input and egress controls remain. Use WHPX on Windows and KVM on Linux. |
| IPA | Independently implemented compatibility layer or licensed Apple environment | App Store encryption and platform restrictions apply. |
| DMG | Local macOS host; Virtualization.framework only on supported Mac hardware | A DMG is a disk image. Inspect/mount read-only first; execution requires macOS. Remote VM/service use has additional Apple SLA restrictions. |

## Services

1. **Web client** — package upload, metadata, session status and remote display.
2. **API** — validates uploads, stores opaque file IDs and creates execution sessions.
3. **Format adapters** — inspect package metadata and identify launch candidates.
4. **Runner manager** — provisions a disposable environment for each session.
5. **Display gateway** — streams the remote desktop to the browser and forwards input.
6. **Cleanup worker** — destroys the environment and removes temporary files.

## First milestone: DEB

1. Accept a bounded upload and inspect its control metadata without installing it.
2. Determine architecture, dependencies and candidate executables.
3. Start a disposable Linux environment with a virtual display.
4. Install and launch the package only inside that environment.
5. Stream the display to the browser.
6. Stop the session and destroy the environment.

The API currently implements step 1 only. It deliberately does not run package maintainer scripts or execute package binaries on the host.

## Isolation requirements

- One disposable container or VM per execution session.
- Non-root execution wherever possible.
- CPU, memory, process-count and wall-clock limits.
- No Docker socket, host filesystem mounts, host network or privileged capabilities inside the runner.
- Egress denied by default; allow network access only through an explicit policy.
- Upload size limits, file type inspection and malware scanning.
- Session authentication, quotas, audit logs and automatic cleanup.
