# IPA runtime integration plan

## Priority and current truth

## Current progress

The IPA path has progressed beyond intake: the current CI run proves a real SiLike sample IPA can be transferred from RunEverything, installed by SiLike, launched, rendered into its guest canvas and receive browser pointer input. This is a controlled sample result, not a claim that arbitrary iOS apps work.

Verified in two separate CI runs. Runtime Bridge Validation [52662578700](https://github.com/ftrevino739-ctrl/RunEverything/actions/runs/52662578700) proves Chromium booted SiLike with cross-origin isolation, OPFS and all three WASM modules; the complete prepared system image (`167,415,808` bytes) and its `.ok` marker were read back from `silike-images` and matched `prepared.json` exactly. Chromium reported `navigator.storage.persisted() === false`, so storage was written successfully but the browser did not grant an eviction-protection guarantee. The same run launched Triangle, advanced visible canvas frames past frame 140, and delivered `pointerdown` / `pointerup` to the SiLike canvas; the IPA-specific suite passed **20/20 tests**. A separate earlier run [52622090419](https://github.com/ftrevino739-ctrl/RunEverything/actions/runs/52622090419) recorded a successful HTTP 200 response from the one-time `/api/files/{id}/ipa` endpoint and a failed replay, which is the evidence for an actual external IPA transfer.

A later regression run [52663114641](https://github.com/ftrevino739-ctrl/RunEverything/actions/runs/52663114641) exposed a weakness in the test: Triangle can already be present in SiLike's bundled sample catalogue, so merely finding its bundle in Home is not sufficient proof that the newly uploaded IPA was transferred. That run returned HTTP 200 on the token replay, meaning the transfer was not independently confirmed. The test is being hardened to require the bridge script, the exact API resource request with HTTP 200, SiLike's installation status, and a non-reusable token before reporting success. The full backend suite also continues to show two unrelated Android-agent expectation failures; no Android code is being changed in this IPA-only work.

The latest test does not prove native iOS, arbitrary-app compatibility, guest Internet, or a completed local-host installation on the user's computer. Next acceptance work is to verify input reaches the guest event queue (not only the DOM listener), test stop/expiry and storage isolation, then repeat on the intended local host/browser. Persistent guest sessions and guest Internet remain separate milestones.

IPA remains the sole active development target. Other package-format implementations are not being changed in this work.

## What the SiLike source establishes

The inspected `rippleicethorn/SiLike-Android` source describes a browser-hosted iOS compatibility runtime:

- The guest runtime is WebAssembly and uses browser workers, shared memory, OPFS-backed storage and WebGPU when available.
- The page expects a cross-origin-isolated origin (COOP/COEP/CORP headers) for SharedArrayBuffer and its worker pool.
- The Android port's `LocalHostServer` serves the page and bundled runtime from localhost and adds those isolation headers. Its desktop JVM host can serve the same shell.
- The page's IPA flow installs a selected IPA into the guest environment. Its input listeners enqueue pointer records for the guest's `_silike_touch` WebAssembly export. The source's current browser page fetches its sample catalogue/IPA; it does not expose a general-purpose guest networking bridge in the inspected `silike.js`.
- The SiLike README explicitly lists missing Darwin/CFNetwork interfaces, including `CFHTTPMessage*`, as a cause of apps that install and launch but remain on a white startup screen.

The SiLike README also distinguishes the Apache-2.0 web-shell files from the bundled runtime and system-image assets. Before copying bundled runtime binaries into RunEverything or redistributing them, their applicable terms and provenance must be verified. This is a repository integration requirement, not something the user needs to decide. See [the network milestone plan](ios-networking.md) for the guest Internet work.

## Local asset acquisition and first-run system data

RunEverything includes `scripts/Install-SiLikeRuntime.ps1` for Windows and `scripts/install-silike-runtime.py` for cross-platform local setup. They download a pinned SiLike-Android source archive, extract the SiLike shell/runtime and its prepared root-image parts into the ignored local directory, validate `prepared.json`, check the WASM headers, and verify the compressed image parts against the manifest's SHA-256 and size. The installer prompts before downloading.

**Important distinction about “Apple system data”:** this integration does not fetch an Apple IPSW or proprietary iOS restore image. The pinned SiLike build supplies its own prepared compatibility-system image: `prepared.json` declares 167,415,808 decoded bytes (57,658,584 transfer bytes) split into 40 parts. SiLike's `preparation.js` downloads/validates those parts from the local SiLike host and persists the guest image in browser OPFS on first start. That is the correct SiLike flow; adding a second Apple-firmware downloader would duplicate the runtime's system preparation and would not turn the guest into native iOS.

The pinned upstream snapshot is `cb39450ef8e32d47a0a73c9d043441d045dca8a7`. This is an acquisition convenience, not a license grant. The upstream README describes the prepared system image and runtime as bundled/offline assets; the upstream notice marks selected shell files Apache-2.0 but does not grant a clear license for the bundled runtime and system-image payloads. RunEverything keeps these assets local and does not commit or deploy them. Do not redistribute them until their terms are confirmed. Asset presence and a healthy endpoint alone do not prove an IPA works.

## Target architecture

Do not run an IPA with Wine, Debian, or an Android emulator. The IPA runtime is a separate browser/WASM execution target.

1. **Local isolated web host.** Implemented: the local API serves the SiLike shell at `/ios-runtime/`, adds COOP/COEP/CORP headers, and serves same-origin assets from a read-only local mount. It never embeds `run.silike.app`. The binary/runtime asset bundle is not copied into this repository because the upstream notice does not provide a clear license grant for it; see `local-runtime/silike/README.md`.
2. **IPA handoff.** Implemented: the Execute page opens the local runtime with a short-lived capability in the URL fragment; the injected bridge immediately removes the fragment, waits until SiLike Home is visible and its IPA input is enabled, then fetches the staged IPA from the same-origin API, consumes the token, and dispatches a File into SiLike. SiLike clears the input inside its change handler, so the browser end-to-end test verifies that the bundle appears in the installed-app list instead of expecting the input to remain populated. The staged upload is deleted after transfer.

**First-run system preparation.** SiLike owns its system-image download and browser storage lifecycle. On a first visit it shows its own download/prepare progress and stores the guest system in OPFS. RunEverything does not need a second, duplicate Apple-system-data download screen: its bridge waits for SiLike to finish preparation before handing over the IPA. The separate pinned SiLike engine/assets bundle is acquired on the local host with `scripts/install-silike-runtime.py`; that bundle is not the same as the browser's first-run guest-system preparation.
2. **IPA intake and inspection.** Upload the IPA to the local API, enforce the configured size limit, calculate SHA-256, and inspect the ZIP central directory without extracting arbitrary paths. Validate that it contains a plausible `Payload/*.app/Info.plist`; report bundle identifier, version, executable, supported architectures and encryption status where those facts can be established. Reject traversal paths, symlinks, duplicate normalized paths, malformed archives and decompression bombs.
3. **Browser runtime.** Start the guest runtime in the isolated browser origin. The browser owns the WASM memory, worker pool, OPFS guest disk and WebGPU canvas. Do not pretend this guest is a Docker desktop process. The current PNG/Xvfb session transport is not the correct display path for the WASM runtime; the page must render the guest canvas directly and expose bounded input.
4. **Session boundary.** Give each run a random session identifier and short-lived capability. Keep IPA bytes and guest storage isolated per session; clear them when the session expires or is stopped. Do not expose the Docker socket, internal runner tokens or host filesystem to the guest.
5. **Network, later milestone.** First prove offline boot/install/launch. Then implement guest-side Darwin networking APIs and a controlled bridge. Browser WASM cannot open arbitrary host TCP/UDP sockets directly. A bridge needs DNS resolution, TCP/TLS semantics, WebSocket/HTTP support, and eventually UDP/datagrams for real-time apps. Egress must be opt-in and deny loopback, private, link-local and cloud-metadata destinations; apply per-session bandwidth, connection and time limits. Never simply change Docker `network_mode=none` to `bridge`.
6. **Compatibility reporting.** Show separate states for archive validation, install, launch, graphics, and networking. A successful install is not proof that an app launches; a visible home screen is not proof that login or gameplay works.

## IPA milestones

### IPA-1 — intake and archive validation — implemented

- [x] Add an IPA-specific upload endpoint and browser client route.
- [x] Validate ZIP structure and `Payload/*.app` layout without extracting files.
- [x] Read `Info.plist` as data; never execute the uploaded app or helper scripts on the API host.
- [x] Store in the local upload area with random IDs, SHA-256, size limits, one-time token digests and TTL cleanup.
- [x] Reject traversal paths, duplicate normalized paths, symlinks, encrypted ZIP entries, suspicious compression ratios, malformed archives and oversized expanded content.
- [x] Test valid and malformed IPAs, missing app metadata/executable, invalid bundle IDs, path traversal, symlinks, duplicate entries, compression bombs, upload size limits and deletion/token revocation.
- [x] CI installs and launches the externally transferred Triangle IPA in SiLike; arbitrary-app compatibility remains unproven.

### IPA-2 — boot the runtime in RunEverything

- [x] Implement the local static host, read-only asset mount, and COOP/COEP/CORP response headers.
- [x] Implement a one-time, same-origin IPA handoff into SiLike's existing file input.
- [ ] Run `scripts/Install-SiLikeRuntime.ps1` on the Windows host and verify the local runtime reports `available: true`.
- [x] Verify `crossOriginIsolated === true` in headless Chromium CI; local host/browser verification remains pending.
- [x] Boot SiLike Home in headless Chromium CI; compile all three WASM modules; create a WebGPU device; access OPFS.
- [x] Transfer the Triangle IPA through RunEverything's one-time API capability and verify its bundle appears in SiLike's installed-app list.
- [x] Launch the externally transferred Triangle IPA and verify visible guest canvas frames in Chromium.
- [x] Dispatch mouse input and verify SiLike's app canvas receives `pointerdown` and `pointerup`; strengthen this to assert the guest `_silike_touch` queue consumes the events.
- [ ] Repeat the full install/launch/render/input flow on the intended local host/browser.
- [ ] Add a desktop browser end-to-end test using the existing headless Chrome/CDP approach.
- The Execute button opens the runtime only when its required local assets are present; it does not claim an IPA was executed merely because upload validation passed.

### IPA-3 — persistent session lifecycle

- Tie OPFS guest storage and uploaded IPA to a single local session.
- Add stop/expiry cleanup and tests proving sessions do not share files or guest state.
- Preserve the existing .deb/.exe paths unchanged.

### IPA-4 — guest networking

- Inventory the guest runtime's imported Darwin symbols and actual network calls.
- Implement the smallest needed CFNetwork/Foundation compatibility layer with explicit tests.
- Add a browser-safe host bridge using a constrained WebSocket or WebTransport tunnel to a local network broker.
- Add DNS, TCP/TLS and HTTP tests before UDP.
- Test a controlled HTTPS endpoint first; only then test apps that require login or real-time services.
- Roblox is a stress-test candidate, not a compatibility promise. It may require APIs, graphics behavior, UDP and platform services beyond basic internet access.

## Later targets

### APK-1 — Android

After IPA-1 through IPA-3 are complete, add a dedicated Android runtime. It must have its own guest isolation, graphics/input path, storage lifecycle and network policy. Do not reuse SiLike's iOS guest runtime for APK files.

### DMG-1 — macOS

Only after APK has a working end-to-end path, investigate whether a legally and technically viable macOS runtime exists for the target deployment. A DMG is a disk image, not itself an executable runtime; inspect and mount/extract it safely before deciding how to launch its contents. Do not claim native macOS compatibility from a Linux or Wine container.

## Definition of done for the IPA priority

IPA support is not complete until a clean CI run proves: safe IPA upload and inspection; isolated session creation; cross-origin-isolated WASM boot; install and launch of a known unencrypted test IPA; visible guest graphics; guest-consumed input; stop/expiry cleanup; and a local-host/browser acceptance run. Networking is a separate milestone and must be reported separately. The latest CI already proves the upload, SiLike install, launch, visible canvas frames and DOM pointer delivery for Triangle; it does not yet prove guest queue consumption, session isolation/cleanup or local-host acceptance.

## Browser Metal AIR bridge (new implementation stage)

The repository now contains `wasm/metal2vulkan-bridge`, a small Rust/`wasm-bindgen` wrapper around the pinned `steelbrain/metal2vulkan` translator. It exposes `translate_compute(air_bitcode, device_profile_json, entry_point)` to browser JavaScript and returns little-endian SPIR-V bytes. The CI probe now builds this wrapper for `wasm32-unknown-unknown` and generates the matching browser JS glue instead of merely compiling the upstream Rust libraries as `.rlib` files.

This is a callable compiler boundary. The wrapper now also includes Naga 31.0.1 with only the `spv-in` and `wgsl-out` features and exports `spirv_to_wgsl(bytes)`, which parses and validates SPIR-V before emitting WGSL. The Naga-enabled wrapper and generated `wasm-bindgen` browser glue compile successfully in CI (`52121116443`); the generated WASM module is approximately 13 MB. This validates the compiler artifact and its exports, not arbitrary Metal shader compatibility. The current SiLike Triangle E2E separately demonstrates visible guest canvas frames using the pinned runtime's existing graphics path; it does not establish broad support for arbitrary precompiled Metal libraries. The current AIR wrapper is specifically a compute-pipeline translator; it cannot satisfy SiLike's failing vertex/fragment functions by itself. The pinned SiLike `gpu.js` sends precompiled Metal libraries through `NEW_LIBRARY` and currently returns an empty function map for them, while source libraries take a separate MSL-to-SPIR-V path. The next implementation must parse the metallib function table, compile the requested vertex/fragment pair through `Device::compile_render_pipeline`, translate both stage modules to WGSL, preserve stage reflection/bindings, and connect that result to `NEW_RENDER_PIPELINE`. A compute-only success must not be reported as an IPA graphics fix. The next step is to feed the existing compositor/sample AIR library and entry points through this bridge, then create real WebGPU shader modules and pipelines. The translator's typed refusal must remain a hard failure; never substitute an approximate shader silently.
