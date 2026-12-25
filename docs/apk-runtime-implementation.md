# Android APK — runtime and execution architecture

## Current implementation

The backend now accepts a bounded .apk upload and parses the compiled Android binary XML manifest without extracting or executing package contents. It records the package name, version, version code, min/target API, app label when literal, base-vs-split type and DEX count. The archive is stored using a random ID and one-time capability; delete and TTL cleanup remove staged files.

Host-side setup and smoke tools were added:

- scripts/install-android-runtime.py downloads the official Android command-line tools, verifies their SHA-256, prompts for SDK license acceptance, installs the Android Emulator and a Google APIs x86_64 system image, and creates one AVD.
- scripts/run-android-avd.py starts that AVD headless, wipes its guest data, waits for boot, disables Wi-Fi/mobile radios for the smoke test, installs a test APK, resolves its launcher activity, opens it and saves a screenshot.

These scripts run natively on Windows or Fedora; the Android Emulator is not placed inside the existing Docker runner. At this stage they are local smoke tools, not yet connected to the Execute button or browser session gateway. The APK API continues to return execution.available=false.

## System image distribution

Do not bundle Android system images in GitHub, Docker layers or the RunEverything web assets. The local installer gets them from Google's official Android SDK repository using sdkmanager, under the SDK license the operator reviews and accepts.

Default image:
- Android 17, API 37 (stable channel)
- google_apis variant (not a Google Play Store image)
- x86_64 ABI for the user's Ryzen/Windows and Fedora x86-64 hosts
- AVD guest RAM 1536 MB, 2 vCPUs, 720×1280 software-rendered display and 4 GB data partition

Android 18 / API 38 was in beta in December 2026 and is not the default compatibility target. The API level can be changed with --api-level; stable image availability must be confirmed by the SDK manager.

## iDroid research — do not switch architectures

The current iDroid project runs iOS user space on an ARM64 Android device, not Android on iOS. It downloads Apple's iOS firmware on demand (about 11 GB in the current README, with around 50 GB free storage recommended), then uses its ikernel compatibility layer to answer XNU system calls, Mach IPC and IOKit calls. It maps guest processes to Linux processes and translates Metal to Vulkan on supported GPUs.

This is a novel approach for an ARM64 Android host. It is not a generic iOS virtual machine, and it cannot be dropped into RunEverything's browser/WASM runtime or the user's x86-64 Ryzen host without a major architecture port and ARM64 execution strategy. It also remains work in progress and reports some apps with networking issues. It does not replace SiLike for our current desktop/browser IPA path.

The useful idea is downloading large, licensed system payloads on demand rather than committing them to Git. We adopt that distribution pattern for Android through Google's SDK Manager. SiLike's current root image is much smaller than iDroid's full iOS firmware bundle, so the current IPA architecture remains unchanged.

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
- [ ] Add the authenticated local host agent and API proxy.
- [ ] Add per-session temporary AVD userdata and lifecycle cleanup.
- [ ] Add display/video plus touch and keyboard input to the web client.
- [ ] Keep APK Execute disabled until this end-to-end path passes.

### APK-4 — networking and compatibility
- [ ] Add controlled egress broker and DNS/IP policy.
- [ ] Validate HTTPS, WebSockets and certificate behavior.
- [ ] Validate UDP/realtime traffic separately.
- [ ] Publish app-by-app compatibility; do not promise that every game or APK works.

## References

- iDroid: https://github.com/tiann/iDroid
- Android SDK Manager: https://developer.android.com/tools/sdkmanager
- Android platform SDK releases: https://developer.android.com/tools/releases/platforms
- Android Emulator command line: https://developer.android.com/studio/run/emulator-commandline
- Emulator acceleration: https://developer.android.com/studio/run/emulator-acceleration
