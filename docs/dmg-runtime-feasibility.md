# macOS DMG — feasibility and implementation boundary

## Current state

The backend accepts .dmg uploads and parses the UDIF koly trailer and XML property-list block map without mounting or executing the image. It checks segment count, footer version, data/resource/XML bounds, plist structure and partition-map count. The endpoint reports execution.available=false.

The original shell helper remains for manual debugging. Execute now also has a loopback Fedora/Darling host agent: it consumes the one-time DMG upload capability, mounts read-only, lists .app bundles, creates a separate Xvfb display protected by a per-session MIT-MAGIC-COOKIE-1 Xauthority file (no unrestricted `-ac` access), returns PNG captures and accepts constrained input. The browser shows the mounted desktop immediately and refreshes it while the session is active. Launch still requires confirmation and runs with the local user's privileges. The host path is wired into the browser client but has not yet been exercised on a real Fedora machine with a real DMG.

## Open-source execution approach

- Darling is a Darwin/macOS compatibility layer for Linux. It implements Mach IPC, POSIX/Darwin system calls and Apple-framework compatibility on Linux. Its main project is GPL-3.0; dependencies and submodules may have their own licenses. RunEverything does not copy or vendor Darling code; the helper invokes a separately installed executable.
- DMG mounting uses Darling's own hdiutil attach method documented by the project. The helper asks for a read-only attach and calls hdiutil detach when finished.
- darling-dmg is an optional separate FUSE reader for UDIF/HFS/HFSX and read-only APFS images when built with the APFS reader. It is GPL-3.0, depends on FUSE 2, and is not currently vendored or bundled.
- GUI app support in Darling remains experimental. CLI tools are the more realistic first compatibility target. A GUI app opening on the local Fedora desktop is not yet a browser-streamed session.

## Security and limitations

Darling prefixes provide mount and PID namespaces, but Darling documentation explicitly notes that its containerization does not yet add a network namespace and applications can reach the host through /Volumes/SystemRoot. Therefore the local helper is not a security sandbox. Use only trusted DMGs and trusted apps. Do not expose this helper as a public multi-user execution service or run arbitrary uploads until a stronger OS sandbox, network policy and display gateway exist.

Do not disable Gatekeeper, signature checks or macOS security on a Mac. Darling is a compatibility environment, not a licensed Apple macOS guest. The Mac-only Virtualization.framework path remains a separate option for cases where a genuine macOS guest is required.

## Milestones

### DMG-1 — safe intake and container inspection
- [x] Bounded upload and SHA-256.
- [x] UDIF koly trailer validation.
- [x] Validate file offsets and XML property-list bounds.
- [x] Parse block-map count and partition names without mounting.
- [x] Reject malformed, segmented and legacy resource-fork-only images with explicit errors.
- [ ] Validate against a corpus of real UDIF images, including zlib, bzip2, LZFSE and APFS.

### DMG-2 — local Fedora Darling smoke path
- [x] Document Darling as an external runtime dependency.
- [x] Add a local helper that attaches read-only, locates .app bundles and requires confirmation before launching.
- [ ] Test the helper on Fedora 45 with real HFS+ and APFS images.
- [ ] Validate x86_64 GUI applications and local XWayland display support.
- [ ] Add a controlled sample-app smoke test and cleanup checks.

### DMG-3 — browser session integration
- [x] Add a loopback-only host agent accepting the exact HTTPS Pages origin.
- [x] Transfer the staged DMG using a one-time capability; do not mount host directories into Docker.
- [x] Mount read-only through Darling hdiutil and enumerate bundles from the mounted image.
- [x] Create an Xvfb display, capture PNG frames and forward constrained pointer/keyboard input.
- [x] Require explicit confirmation before opening a selected app; detach and clean up on stop.
- [ ] Test the complete session on Fedora 45 with real HFS+/APFS DMGs and GUI apps.
- [ ] Add OS-level containment and strict egress isolation before accepting untrusted or public uploads.

### DMG-4 — Mac-native path
- [ ] Add a macOS local helper using Apple's disk-image tools to mount read-only.
- [ ] Verify signatures and Gatekeeper state before opening contents.
- [ ] Prototype Virtualization.framework only on a supported Mac and only for an allowed licensing use case.

## References

- Darling: https://github.com/darlinghq/darling
- Darling software install and DMG instructions: https://docs.darlinghq.org/installing-software.html
- Darling hdiutil usage: https://docs.darlinghq.org/what-to-try.html
- darling-dmg read-only and APFS support: https://github.com/darlinghq/darling-dmg
- Apple Virtualization.framework: https://developer.apple.com/documentation/virtualization
- Apple macOS Software License Agreements: https://www.apple.com/legal/sla/


## Browser-connected Fedora host agent

`scripts/dmg-host-agent.py` is the local bridge used by Execute. It binds to `127.0.0.1:8012`, accepts only the configured HTTPS Pages origin, fetches the staged DMG with its one-time upload capability, and mounts the image read-only through Darling `hdiutil`. It then catalogs `.app` bundles, starts a dedicated Xvfb display, captures that display as PNG, and maps browser pointer/keyboard events to `xdotool`.

Launching a selected app requires a separate explicit confirmation in the browser. The agent only accepts an application path returned by its own mount catalog; it does not accept arbitrary shell commands. Stop detaches the image and destroys the Xvfb display and staging directory. A watchdog closes the session after 15 minutes without user input or one hour maximum lifetime, including when the browser tab is closed.

**Security boundary:** Darling is a compatibility layer, not a VM or security sandbox. The app runs with the local user's privileges and may access the host network. This route is therefore for trusted DMGs only and is not suitable for public multi-user uploads. The agent's loopback binding and origin check reduce remote drive-by access but do not turn Darling into a sandbox. `.pkg` installer scripts are not run. GUI behavior depends on Darling's experimental support; no real DMG was launched in CI.

The Darling host agent also requires `xauth`. Each session creates a private MIT-MAGIC-COOKIE-1 file with mode `0600` and starts Xvfb with `-auth`; it no longer uses unrestricted `-ac` access. Fedora installations should include `xorg-x11-xauth` alongside Xvfb, xdotool, xwd and ImageMagick. The health endpoint reports the missing dependency before accepting a session.
