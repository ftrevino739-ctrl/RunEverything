# macOS DMG — feasibility and implementation boundary

## What a DMG is

A .dmg is a macOS disk-image container, not an executable. It may contain an .app bundle, a .pkg installer, scripts, documents or several files. RunEverything must inspect the image before choosing an execution action.

## Technically viable host

Mounting and launching macOS applications requires a compatible macOS host. A future local Mac adapter can inspect image metadata, mount the image read-only and without Finder automation, identify .app/.pkg contents, record architecture and bundle metadata, and check signatures/Gatekeeper status. It must not silently remove quarantine, bypass notarization, disable Gatekeeper or install packages without explicit user approval.

For stronger isolation, Apple provides Virtualization.framework. Current Apple documentation describes macOS guests on Apple silicon, configured with a supported virtual hardware model and Apple-provided restore media. This is not a macOS runtime for the user's Windows/Fedora PC.

## Apple license boundary

The current macOS Software License Agreement applies to Apple-branded systems. Section 2B(iii) allows up to two additional virtualized macOS instances on an Apple-branded computer already running macOS for the listed purposes, including software development, testing, macOS Server and personal non-commercial use. The same section excludes service-bureau, time-sharing, terminal-sharing and similar use except for the specific permitted developer-services arrangement in Section 3. Section 2J restricts running Apple software on non-Apple-branded computers. The license also separately restricts virtualizing iOS/iPadOS and other Apple operating systems on a Mac.

Product consequences:
- Do not build a shared public macOS VM pool or market remote DMG execution as a general SaaS feature.
- Do not install or distribute macOS images for use on the user's Windows/Fedora PC.
- A local Mac-only adapter may inspect a DMG and, with explicit user action, open its contained app on that same Mac. This is local execution, not a sandbox.
- A virtualized macOS development/test mode needs a compatible Mac, Apple-provided restore media, a correctly licensed use case and a separate security review. Do not assume the general VM grant authorizes remote user sessions.

This is an engineering boundary, not legal advice. The applicable license accompanying a user's hardware/software may differ; review that agreement before shipping virtualization or remote-control features.

## Milestones

### DMG-1 — safe inspection (not implemented)
- [ ] Accept .dmg with size limits and SHA-256.
- [ ] Inspect image metadata without launching content.
- [ ] On macOS only, mount read-only and inspect contents.
- [ ] Identify .app/.pkg, architectures, signatures and Gatekeeper state.
- [ ] Reject malformed, encrypted or unsupported images with a clear reason.

### DMG-2 — local Mac launch (not implemented)
- [ ] Add a native macOS helper; never route DMG to Wine or Debian.
- [ ] Require user confirmation before opening an app or installer.
- [ ] Verify code signing and Gatekeeper without bypassing user protections.
- [ ] Run only on the user's local Mac; clearly state that this is not VM isolation.

### DMG-3 — optional development VM (not implemented)
- [ ] Prototype a Swift Virtualization.framework helper on Apple silicon.
- [ ] Use Apple-provided restore images and supported hardware models.
- [ ] Confirm the exact Apple license use case before enabling any VM lifecycle or remote desktop.
- [ ] Prove snapshot reset, storage isolation, display/input and cleanup.

## References

- Apple Virtualization framework: https://developer.apple.com/documentation/virtualization
- Virtualize macOS on Apple silicon: https://developer.apple.com/documentation/virtualization/virtualize-macos-on-a-mac
- macOS Software License Agreements: https://www.apple.com/legal/sla/
- Current macOS 27 agreement: https://images.apple.com/legal/sla/docs/macOS27.pdf
