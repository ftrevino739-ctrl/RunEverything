# Architecture

## Goal

A user uploads an application package, selects **Run**, and interacts with the application in a browser tab. The browser is a client; execution happens in a separate, disposable environment.

## Format plan

| Format | Runtime direction | Notes |
|---|---|---|
| DEB | Linux container + virtual display | First target. Package metadata and upload are implemented first. |
| EXE | Windows VM or compatible isolated runtime | Compatibility varies by application. |
| APK | Android Emulator (QEMU) on the local host | Upload capability handoff, loopback agent, one-AVD install/launch, PNG display and constrained input are wired into Execute. Hardware acceptance test and host egress firewall/broker remain. Use WHPX on Windows and KVM on Linux. |
| IPA | SiLike WASM runtime served by the local API | Local asset installer, isolated COOP/COEP origin, one-time IPA handoff and structural/integrity readiness checks are implemented. Real WASM boot, IPA install/launch, graphics/input and guest network remain unverified. iDroid is a separate ARM64-only alternative, not the current x86-64 desktop path. |
| DMG | Darling on local Fedora/Linux for limited compatibility | Loopback agent, one-time handoff, read-only DMG mount, `.app` catalog, Xvfb desktop, PNG display and constrained input are wired into Execute. App launch requires explicit confirmation. Darling is not a sandbox; real-Fedora/real-DMG acceptance test remains. Native macOS path is separate. |

The optional iDroid research path is not part of the current x86-64 execution graph. Its Docker/web viewer targets ARM64 Linux or Apple Silicon and downloads Apple's firmware on demand. It may be revisited for an ARM64 host, including the project's experimental macOS profile, without replacing the SiLike/Android Emulator/Darling adapters used by the current Windows/Fedora PC.

## Runtime acquisition and platform roadmap

Large system images are not committed to GitHub or embedded in the frontend. The host-side installer downloads Android SDK components through Google's SDK Manager under the operator's accepted SDK terms. The SiLike payload is kept in the local ignored asset directory because its bundled runtime/system-image license is not clearly granted for redistribution. The same on-demand pattern can be used for Fedora base images and other lawful runtime assets.

After IPA, APK and DMG, the next family is Fedora:
- RPM: use a Fedora-based isolated image and DNF/RPM within a disposable session.
- Flatpak: use a separate adapter with OSTree runtimes, bubblewrap, D-Bus and portals. This must not be treated as a plain RPM or run inside the existing Debian runner without a dedicated sandbox design.

Each adapter should expose the same browser-facing upload/session/display contract, but retain its own execution engine and security boundary.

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
