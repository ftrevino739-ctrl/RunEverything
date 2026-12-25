# Android APK runtime — implementation plan

## Actual state

APK intake and inspection have a first backend implementation:

- POST /api/files/apk accepts a bounded .apk upload, calculates SHA-256 and issues a random ID plus one-time upload capability.
- The API checks ZIP entry count, paths, duplicates, symbolic links, encrypted entries, expanded size and suspicious compression ratios.
- It parses the compiled Android binary XML manifest without extracting the archive or executing code.
- It returns package name, literal app label when present, version, version code, min/target Android API, base-vs-split APK and DEX count.
- Delete and TTL cleanup remove the staged APK.

The endpoint is inspection-only and always returns execution.available=false. The browser UI must not claim APK execution until the emulator, display, input and cleanup loop are complete. The parser has synthetic binary-manifest tests; it still needs validation against a diverse corpus of real APKs.

## Runtime selection

Use the official Android Emulator (QEMU) as a separate host runtime adapter. Do not run APK files with Wine or the Debian desktop runner, and do not hide the emulator inside an ordinary Docker container: hardware acceleration belongs to the host hypervisor.

Host accelerators:
- Windows 11: Windows Hypervisor Platform (WHPX).
- Fedora/Linux: KVM.
- macOS, if supported later: Hypervisor.framework.

Google's current acceleration guide recommends WHPX on Windows and notes the Android Emulator Hypervisor Driver sunset at the end of 2026. Do not build a new Windows path around the retiring driver.

The first profile should use one host-matching AVD and one active session at a time. For the current 8 GB PC, do not start an AVD when Docker/Wine sessions leave insufficient memory. Bound guest RAM, vCPU, disk size, wall-clock time and host concurrency. Start with a stable Google APIs system image; do not bundle Google Play images in this repository. Provision SDK components on the local host under their applicable terms.

## Session lifecycle

1. Validate the APK and retain its random ID/capability.
2. Create an ephemeral AVD userdata directory from a known clean system image; never share writable userdata across sessions.
3. Start one emulator process without a visible host window, with bounded resources and no shared host folders, clipboard, camera or microphone by default.
4. Keep the emulator console and ADB ports local to the supervisor; never expose them to the browser or LAN.
5. Wait for sys.boot_completed, confirm ABI/API compatibility, then install using ADB. Split APKs require a separate, explicit install-multiple path.
6. Resolve the launchable activity through Android Package Manager; do not trust a guessed activity name from uploaded metadata.
7. Stream the guest display and forward bounded touch, key and text input. PNG screenshots may be used for a first smoke test; the product path needs measured low-latency video.
8. Stop the emulator and destroy its per-session userdata on stop or TTL. Bound logs and redact authentication data.

## Network policy

The Android Emulator provides NAT, DNS configuration and an HTTP proxy option. NAT alone is not an egress security policy: a guest can otherwise make arbitrary outbound requests through the host. Begin with egress denied or a per-session policy proxy. Deny loopback, private, link-local and cloud-metadata destinations; filter both DNS answers and resolved IPs; apply byte, rate, socket and duration limits. Test HTTPS first; test WebSockets and UDP separately.

Do not attach the Android guest to Docker's bridge network as a shortcut. Do not expose ADB, emulator console or emulator gRPC control ports to the public network.

## Acceptance milestones

### APK-1 — safe intake
- [x] Bounded upload, SHA-256 and one-time upload capability.
- [x] ZIP path, duplicate, symlink, encryption, expansion and compression checks.
- [x] Bounded Android binary XML parser for package and SDK metadata.
- [x] No extraction or execution during inspection.
- [x] Delete and TTL cleanup.
- [ ] Validate parser against signed production APKs from different build tools and SDK levels.

### APK-2 — one local Android Emulator
- [ ] Detect SDK, emulator, ADB, host hypervisor and system image.
- [ ] Provision or reuse a clean single AVD with host-matching ABI.
- [ ] Boot, install, launch and stop a known open-source sample APK.
- [ ] Verify graphics, touch, keyboard, audio and per-session data isolation.
- [ ] Measure CPU/RAM on the 8 GB host; default to one active AVD.

### APK-3 — browser sessions
- [ ] Add a dedicated Android session manager without changing Debian/Wine.
- [ ] Add measured low-latency video and touch/key mapping.
- [ ] Prove stop/TTL cleanup and absence of cross-session userdata.
- [ ] Enable the Execute UI only after the full lifecycle is tested.

### APK-4 — guest Internet
- [ ] Test DNS and proxy routing through a restricted egress broker.
- [ ] Test HTTPS, WebSockets, certificate validation and sign-in on controlled apps.
- [ ] Test UDP and realtime traffic independently.
- [ ] Report support by capability; never promise universal APK or game compatibility.

## References

- Android Emulator acceleration: https://developer.android.com/studio/run/emulator-acceleration
- Emulator command line, ADB installation and network flags: https://developer.android.com/studio/run/emulator-commandline
- Emulator snapshots: https://developer.android.com/studio/run/emulator-snapshots
