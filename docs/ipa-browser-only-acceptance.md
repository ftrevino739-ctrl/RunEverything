# Browser-only IPA execution: acceptance target

**Status: not complete.** This document separates the already-tested local browser runtime from the actual RunEverything product requirement: open the website, choose an IPA, and run it in the browser without PowerShell, a localhost API, Docker, or a separately installed host.

## What has been proven

The current repository contains a real browser/WASM SiLike integration, not an iOS simulator running in a container.

- IPA intake and archive inspection exist in the FastAPI backend. They enforce archive/path/size checks, inspect metadata and encryption, and issue one-time transfer capabilities.
- The local static host serves the SiLike page and its prepared runtime with COOP/COEP/CORP headers.
- The handoff transfers the staged IPA to SiLike's file input, then the guest can install, launch, render and receive pointer input.
- The Windows CI workflow run [53003235577](https://github.com/ftrevino739-ctrl/RunEverything/actions/runs/53003235577) passed the `windows-ipa-runtime-install` job, including the headless Edge Triangle IPA lifecycle. Its IPA-specific regression tests and SiLike Chromium boot also passed. The overall workflow was **not green** because the separate general backend test step failed.

These results prove the local-host/WASM path for the tested samples. They do **not** prove the public GitHub Pages site can execute an IPA without a local API. The current public frontend still points to `127.0.0.1:8000` when no API URL is configured.

## Required product behavior

The browser-only path must satisfy all of these requirements:

1. The user opens RunEverything on the web, chooses `IPA`, and selects or drops a file in the page.
2. The browser handles the IPA bytes directly. It must not ask the user to clone the repository, run PowerShell, start a localhost API, install Docker, or start a host agent.
3. The selected `File` is handed to the SiLike installer in the same origin and browser context. No upload to a developer's PC or secret-bearing public API is needed for the basic offline execution path.
4. SiLike prepares its own compatibility-system image on first launch and stores its state in browser OPFS. RunEverything must show the actual preparation/install/launch states, not treat metadata validation as execution.
5. The user sees the guest display and can send pointer/keyboard input. Session cleanup must remove that IPA's app data without deleting the shared prepared runtime.
6. A clean browser test must cover upload, install, launch, visible frames, guest input, stop, and session isolation in the deployed site.

The local API path may remain a developer/test harness, but it is not the end-user workflow and must not be a prerequisite for the public IPA feature.

## Hosting requirement

The SiLike browser runtime requires a cross-origin-isolated top-level document. In practice the deployed origin must return:

- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Embedder-Policy: require-corp`
- same-origin/CORS/CORP-compatible responses for all loaded runtime assets and worker scripts

GitHub Pages does not support arbitrary custom response headers. A `_headers` file in the repository is ignored as a header configuration by GitHub Pages, so adding one does not make the existing `github.io` URL cross-origin isolated.

Cloudflare Pages supports a static `_headers` file. The companion `frontend/_headers` in this branch prepares the frontend output for a Cloudflare Pages deployment. **It does not change the current GitHub Pages response headers and does not by itself deploy the site.** The entire top-level RunEverything page and the SiLike runtime need to be served under the correctly isolated origin; isolating only a nested resource is insufficient.

After deployment, verify in the actual browser page (not just in an API health response):

- `self.crossOriginIsolated === true`
- `typeof SharedArrayBuffer === "function"`
- required WebAssembly modules compile
- Web Workers start
- OPFS is available
- WebGPU adapter/device is available where required by the runtime

Do not claim the hosting milestone is complete merely because the static header file exists.

## SiLike system data and redistribution gate

Do **not** download an Apple IPSW or proprietary iOS restore image. The official SiLike site says its compatibility system is written from scratch and contains no Apple code; the browser prepares SiLike's own system data. The official site describes a first load of about 57 MB, requires recent desktop Chrome, and warns that the project is an early preview.

The currently pinned source used by the local installer is the third-party `rippleicethorn/SiLike-Android` port, not an official SiLike source repository. Its `NOTICE.txt` identifies selected web-shell files as Apache-2.0 but does not provide a clear redistribution grant for the bundled runtime binaries and prepared system-image payload. The installer itself warns about this.

Therefore:

- Do not copy the prepared runtime/system image into GitHub Pages, Cloudflare Pages, releases, or another public CDN until the rights holder confirms redistribution terms.
- Prefer an official, documented distribution endpoint or obtain written permission for the exact runtime and image assets.
- A browser fetching the prepared data from an authorized upstream endpoint is preferable to downloading Apple firmware; do not invent an Apple-data downloader.
- Do not claim that every IPA works. SiLike currently accepts unencrypted IPAs; encrypted App Store packages are not supported. The official site also describes the browser build as an early preview.

## Implementation sequence

- [ ] Confirm an authorized source/license for the SiLike shell, WebAssembly runtime and prepared compatibility-system image.
- [ ] Deploy the complete RunEverything frontend on an origin that actually serves COOP/COEP/CORP headers. Cloudflare Pages configuration is prepared by `frontend/_headers`; deployment and live header verification remain pending.
- [ ] Put the permitted SiLike runtime assets at same-origin URLs and verify worker, WASM, WebGPU and OPFS readiness in the deployed page.
- [ ] Add a browser-only IPA intake/handoff path that passes the selected `File` directly to SiLike and removes the `127.0.0.1` dependency for IPA.
- [ ] Add deployed-site E2E coverage for install, launch, visible guest output, input, stop and session isolation.
- [ ] Validate the deployed flow in a normal supported desktop Chrome/Edge browser and record compatibility limitations per app.

## Honest progress reporting

The browser-only acceptance target is currently **0/1 complete end-to-end**: no clean deployed run has yet demonstrated file selection through visible guest execution with no local service. This is a scoped acceptance result, not a statement that the underlying IPA engine is at zero.

Keep the proven local-host CI results separate from the browser-only acceptance result. Do not report 100% until the deployed browser-only acceptance test passes. Do not modify APK, DEB, EXE or DMG while this IPA milestone is the active priority.

## References

- [Official SiLike overview and browser limitations](https://silike.app/)
- [Official SiLike browser runtime](https://run.silike.app/)
- [Pinned third-party SiLike Android port inspected by the installer](https://github.com/rippleicethorn/SiLike-Android)
- [GitHub Pages custom-header limitation discussion](https://github.com/orgs/community/discussions/54257)
- [Cloudflare Pages custom headers](https://developers.cloudflare.com/pages/configuration/headers/)
- [Cross-origin isolation requirements](https://web.dev/articles/coop-coep/)
