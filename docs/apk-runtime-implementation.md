# Android APK — runtime and execution architecture

## Current implementation

The backend now accepts a bounded .apk upload and parses the compiled Android binary XML manifest without extracting or executing package contents. It records the package name, version, version code, min/target API, app label when literal, base-vs-split type and DEX count. The archive is stored using a random ID and one-time capability; delete and TTL cleanup remove staged files.

Host-side setup and smoke tools were added:

- scripts/install-android-runtime.py downloads the official Android command-line tools, verifies their SHA-256, prompts for SDK license acceptance, installs the Android Emulator and a Google APIs x86_64 system image, and creates one AVD.
- scripts/run-android-avd.py starts that AVD headless, wipes its guest data, waits for boot, disables Wi-Fi/mobile radios for the smoke test, installs a test APK, resolves its launcher activity, opens it and saves a screenshot.

These scripts run natively on Windows or Fedora; the Android Emulator is not placed inside the existing Docker runner. The browser is now connected through `scripts/android-host-agent.py`, a loopback-only service on `127.0.0.1:8011`:

1. Execute uploads and validates the APK through the local API.
2. The browser passes the one-time upload capability to the local agent.
3. The agent fetches the APK from `/api/files/{id}/apk`; the API consumes the capability and deletes the staged file after streaming.
4. The agent starts one AVD, waits for Android boot, disables Wi-Fi/mobile data and airplane-mode toggles guest networking off for the session, installs the APK and resolves its launcher activity.
5. Execute lists the installed package, launches the activity, polls PNG screenshots and forwards pointer/keyboard input as Android input events.
6. Stop kills the emulator and removes the temporary APK and log files. A watchdog also stops sessions after 15 minutes without input or one hour maximum age, even if the browser tab disappears.

The host agent binds only to loopback, validates the exact GitHub Pages origin, supports Private Network Access preflights, accepts one active AVD, and never accepts arbitrary shell commands or filesystem paths from the browser. The API URL is fixed to a loopback origin to prevent SSRF. The agent disables Android Wi-Fi/mobile radios and enables airplane mode, but this is only a guest-side restriction, not a host firewall. Until a per-session DNS/IP egress broker is implemented and tested, do not use untrusted APKs or assume network isolation.

CI compiles the host agent and exercises the upload-capability handoff and browser client routing. It does not install a real APK or boot the user's AVD; that physical-host acceptance test remains outstanding.

## System image distribution

Do not bundle Android system images in GitHub, Docker layers or the RunEverything web assets. The local installer gets them from Google's official Android SDK repository using sdkmanager, under the SDK license the operator reviews and accepts.

Default image:
- Android 17, API 37 (stable channel)
- google_apis variant (not a Google Play Store image)
- x86_64 ABI for the user's Ryzen/Windows and Fedora x86-64 hosts
- AVD guest RAM 1536 MB, 2 vCPUs, 720×1280 software-rendered display and 4 GB data partition

Android 18 / API 38 was in beta in December 2026 and is not the default compatibility target. The API level can be changed with --api-level; stable image availability must be confirmed by the SDK manager.

## iDroid research — do not switch architectures

The current iDroid project runs iOS user space on an ARM64 host. Its main Android app targets ARM64 Android devices; the current README also documents a Docker/web-viewer mode on an ARM64 Linux host or Apple Silicon Mac. The iOS profile downloads Apple's firmware on demand (about 11 GB), recommends around 50 GB free storage on-device (or roughly 40 GB for the Docker workflow) and recommends 8 GB RAM for the Docker VM. It uses its ikernel compatibility layer to answer XNU system calls, Mach IPC and IOKit calls, maps guest processes to Linux processes and translates Metal to Vulkan on supported GPUs.

The README also lists macOS 27 on an M1 Mac as experimental, with a separate firmware image and larger storage requirements. This is interesting for a future Apple-Silicon host adapter, but it does not make macOS execution available on the user's x86-64 Ryzen Windows/Fedora PC.

This is a different architecture from a conventional VM or the current browser/WASM runtime. The iDroid Docker viewer is attractive, but it requires ARM64 Linux/Apple Silicon and its current release notes still report that some iOS apps have network failures. It cannot be dropped into the current x86-64 host as-is without an ARM64 strategy and a substantial host/runtime change. It does not replace SiLike for our present desktop/browser IPA path.

The useful idea is downloading large system payloads on demand rather than committing them to Git. We adopt that distribution pattern for Android through Google's SDK Manager. SiLike's pinned root image is 167,415,808 bytes uncompressed, with about 57.7 MB of compressed root-image parts; this is much smaller than iDroid's complete iOS firmware download. Keep the current IPA architecture unchanged.

## Runtime lifecycle target

The eventual web session must not run the emulator inside the Debian/Wine containers:

1. A host agent on Windows/Fedora owns the Android SDK, emulator process and ADB server.
2. The browser-facing API authenticates with the host agent using a local secret; the browser never receives ADB credentials or a host control port.
3. The agent enforces one active AVD, validates the APK session capability, starts a clean guest data directory, installs and launches the app.
4. Video/screenshot capture and bounded touch/key input flow through the session gateway.
5. On stop/TTL, the agent kills the emulator and deletes guest userdata.
6. Egress remains disabled until the per-session DNS/IP policy broker is connected. Disabling Android radios in the current local smoke script is a test convenience, not the final network boundary.

## Host resource policy

The user's Windows PC has 8 GB RAM and a four-core Ryzen. RunEverything should allow at most one AVD at a time, use 1.5 GB guest RAM and 2 vCPUs initially, and refuse to start another emulator while one is active. Hardware acceleration must be confirmed: WHPX on Windows and KVM on Fedora. Software rendering is chosen for the first smoke path; performance and WebGPU/video transport are still to be measured.

Do not start an AVD inside Docker and assume it has access to WHPX/KVM. The Android hypervisor runs on the host, independently from the current disposable Linux/Wine containers.

## Milestones

### APK-1 — safe intake
- [x] Bounded upload, SHA-256 and one-time upload capability.
- [x] ZIP path, duplicate, symlink, encrypted-entry, expansion and compression checks.
- [x] Parse Android binary XML manifest without extracting or executing.
- [x] Delete and TTL cleanup.
- [ ] Test real APKs from different build tools, splits, ABIs and SDK levels.

### APK-2 — local emulator bootstrap
- [x] Download official SDK command-line tools on demand with checksum verification.
- [x] Install API 37 Google APIs x86_64 system image with SDK Manager.
- [x] Create one bounded AVD configuration.
- [x] Add local start/install/launch/screenshot smoke script.
- [ ] Run the installer and smoke test on the actual Windows/Fedora target host.
- [ ] Validate memory headroom and hardware acceleration on both hosts.

### APK-3 — web sessions
- [x] Add a loopback-only local host agent with exact-origin CORS/Private Network Access handling.
- [x] Consume the API's one-time upload capability and stage the APK on the host.
- [x] Start one temporary AVD, install/launch the package, return PNG screenshots and accept constrained touch/keyboard input.
- [x] Stop the AVD and remove staged data on session close.
- [ ] Run a real APK end-to-end on the target Windows/Fedora host and verify the display/input lifecycle.

### APK-4 — networking and compatibility
- [ ] Add controlled egress broker and DNS/IP policy.
- [ ] Validate HTTPS, WebSockets and certificate behavior.
- [ ] Validate UDP/realtime traffic separately.
- [ ] Publish app-by-app compatibility; do not promise that every game or APK works.

## References

- iDroid current README, including the ARM64 Docker/web viewer and experimental macOS profile: https://github.com/tiann/iDroid
- iDroid release notes and current network limitations: https://github.com/tiann/iDroid/releases
- Android SDK Manager: https://developer.android.com/tools/sdkmanager
- Android platform SDK releases: https://developer.android.com/tools/releases/platforms
- Android Emulator command line: https://developer.android.com/studio/run/emulator-commandline
- Emulator acceleration: https://developer.android.com/studio/run/emulator-acceleration
