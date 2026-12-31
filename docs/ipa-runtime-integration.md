# IPA runtime integration plan

## Priority and current truth

## Current progress

The IPA path now has a tested CI lifecycle around the pinned SiLike browser runtime. Windows headless Edge installs, launches, renders, accepts input for and cleans up four unencrypted sample IPAs: Triangle, Counter, Palette and Stopwatch. Headless Chromium covers the Triangle lifecycle. The browser-side Metal bridge is also tested through the patched SiLike GPU shell itself: the real Triangle metallib passes NEW_LIBRARY, NEW_FUNCTION and NEW_RENDER_PIPELINE, and SiLike's own pipelineFor() creates a valid WebGPU pipeline in both Chromium and Edge. These controlled samples prove the tested paths; they do not establish compatibility with arbitrary iOS applications.

In Runtime Bridge Validation run [52903344454](https://github.com/ftrevino739-ctrl/RunEverything/actions/runs/52903344454), both the Windows Edge and Chromium jobs reported `METAL AIR SILIKE GPU OPCODES AND RENDER PIPELINE PASSED`. The test imported the patched `gpu.js`, passed the real Triangle `.metallib` through `NEW_LIBRARY`, created the two Metal function handles with `NEW_FUNCTION`, submitted `NEW_RENDER_PIPELINE`, and verified that the actual SiLike `pipelineFor()` returned a WebGPU pipeline without validation errors. The same Edge run installed, launched, rendered, accepted mouse input for and cleaned up Triangle, Counter, Palette and Stopwatch. The one-time IPA token was consumed and could not be replayed; guest state was isolated per session, restorable, and removed on cleanup while the shared SiLike system image remained available. The test also seeded an expired OPFS session and verified automatic expiry. This verifies the tested Triangle Metal path and four samples, not all Metal graphics paths or arbitrary IPA compatibility.

The Windows PowerShell installer job passed: it downloaded the pinned SiLike snapshot, all 40 root-image parts and the validated Metal AIR bridge, applied the `gpu.js` integration patch, and received `available: true` from the local API health endpoint. The frontend CI passed. The IPA-only backend suite now passes **28/28 tests**. The full backend suite still reports 2 unrelated Android host-agent expectation failures; no Android implementation was changed.

Chromium reported `navigator.storage.persisted() === false` in CI. OPFS writes and readback succeed, but the browser did not grant a persistent-storage eviction-protection guarantee; browser storage pressure may still remove locally stored guest data. The 30-day expiry only removes a session when a valid old heartbeat exists; sessions with unknown timestamps are kept rather than guessed to be abandoned.

Still not proven: the same full flow on the user's own Windows PC and normal (non-headless) browser, Safari/iPad compatibility, guest Internet, native iOS execution, drawing through every possible Metal pipeline, or compatibility with arbitrary IPA files. Guest networking remains a separate milestone. The GitHub Pages `frontend/runtime-config.js` still has an empty `RUNEVERYTHING_API_URL`; the published page cannot connect to an API until a reachable API endpoint is configured. The CI evidence covers four controlled sample IPAs on Windows Edge and Triangle in Chromium, not universal iOS compatibility.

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
- [x] CI installs and launches externally transferred unencrypted sample IPAs in SiLike; arbitrary-app compatibility remains unproven.
- [x] Show IPA encryption and graphics metadata in Execute, inspect thin/fat Mach-O architecture slices, and block encrypted or unverified IPA installation without attempting to decrypt it.

### IPA-2 — boot the runtime in RunEverything

- [x] Implement the local static host, read-only asset mount, and COOP/COEP/CORP response headers.
- [x] Implement a one-time, same-origin IPA handoff into SiLike's existing file input; the bridge waits for SiLike Home and its installer input to be ready before consuming the capability.
- [x] Validate the Windows PowerShell installer on `windows-latest`: it downloads the pinned SiLike assets, `gpu.js`, the 40 root-image parts and the validated Metal AIR bridge; the local API health endpoint reports `available: true`.
- [x] Verify `crossOriginIsolated === true` in headless Chromium CI; local host/browser verification remains pending.
- [x] Boot SiLike Home in headless Chromium CI; compile all three WASM modules; create a WebGPU device; access OPFS and verify the complete prepared image.
- [x] Transfer the Triangle IPA through RunEverything's one-time API capability, verify SiLike reports `App installed.`, and prove the token cannot be replayed.
- [x] Launch the externally transferred Triangle IPA and verify visible guest canvas frames in Chromium.
- [x] Dispatch mouse input and verify the guest WebAssembly `_silike_touch` export accepts both down and up events and drains the pending queue.
- [x] Add a desktop headless Chromium/CDP end-to-end test for external IPA install, launch, rendering and guest input.
- [x] Inspect Triangle's embedded Metal library in browser WASM, compile its vertex and fragment functions to WGSL, and create a WebGPU render pipeline in headless Chromium and Edge.
- [x] Exercise the patched SiLike GPU shell through NEW_LIBRARY, NEW_FUNCTION and NEW_RENDER_PIPELINE, and verify its actual pipelineFor() result in Chromium and Edge.
- [ ] Repeat the full install/launch/render/input flow on the user's own Windows PC and normal browser (CI currently covers headless Edge and Chromium).
- The Execute button opens the runtime only when its required local assets are present; it does not claim an IPA was executed merely because upload validation passed.

### IPA-3 — persistent session lifecycle

- [x] Namespace OPFS guest state, installed bundles, sample markers and home layout by upload session; pass the session namespace into SiLike's bundle worker as well.
- [x] Verify a second session starts empty and that returning to the first restores and launches the installed Triangle app.
- [x] Provide explicit per-session cleanup that waits for a running app to exit, removes that session's guest directory and keys, and keeps the shared SiLike system image/runtime data.
- [x] Prune sessions with a valid heartbeat older than 30 days on the next IPA runtime visit; preserve active, recent and unknown-age sessions.
- [x] Preserve the existing .deb/.exe implementations unchanged.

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

IPA support is not complete until a clean CI run and a local-host/browser acceptance run prove: safe IPA upload and inspection; isolated session creation; cross-origin-isolated WASM boot; install and launch of known unencrypted test IPAs; visible guest graphics; guest-consumed input; and stop/expiry cleanup. CI currently proves the offline lifecycle for four controlled samples in Windows Edge and Triangle in Chromium, and proves Triangle's vertex/fragment WGSL compilation plus WebGPU render-pipeline creation in both browsers. The remaining offline acceptance item is the same full flow on the user's own Windows PC and normal browser. This is not a claim that arbitrary IPA files work. Networking is a separate milestone and must be reported separately.

## Windows GitHub Pages connection without Docker

When no public API URL is configured, the published page offers a local API connection **only while IPA is selected**. It queries only the browser's `loopback-network` permission without sending a request to localhost; a `local-network` grant is not sufficient for `127.0.0.1`. If the browser does not recognize `loopback-network`, it treats the state as `prompt` and still requires the explicit button gesture. If access was previously denied, re-enable Loopback network in Site settings and reload the page. The user must press **Conectar API local**; that explicit gesture starts the first request to `http://127.0.0.1:8000` and lets Chrome/Edge display its Local Network Access permission prompt. The standard CORS allowlist still accepts only the exact GitHub Pages origin. This local mode works when Pages is open in the same Windows PC as the API. It does not contact localhost automatically on page load and does not rely on the deprecated Private Network Access (PNA) header.

Start the IPA-only API from PowerShell in the cloned repository:

```powershell
.\scripts\Start-IPA-Local.ps1
```

The launcher creates an isolated `.venv-ipa`, installs only `backend/requirements.txt`, and serves FastAPI on `127.0.0.1:8000`. It does not install or start Docker, a container runner, or a paid public server. Keep the PowerShell window open. In a second PowerShell window, install the pinned SiLike shell, Metal bridge and prepared compatibility image:

```powershell
.\scripts\Install-SiLikeRuntime.ps1 -SkipApiRestart
```

Confirm the installer prompt by typing `DESCARGAR`. This downloads SiLike's pinned prepared guest image (40 validated parts; 167,415,808 decoded bytes) to the local `local-runtime/silike` directory. SiLike then verifies/prepares that image in the browser's OPFS on its first start. It is **not** an Apple IPSW and does not make the guest a native iOS installation.

Open [RunEverything on GitHub Pages](https://ftrevino739-ctrl.github.io/RunEverything/) in that same Windows PC and choose IPA. If using an iPad, `127.0.0.1` points to the iPad itself, not the Windows PC; this loopback path is intentionally not presented as iPad-to-PC networking. A browser-based remote/LAN transport for that case remains unimplemented. The API remains bound to loopback and must not be exposed to the public Internet.

## Browser Metal AIR bridge and WebGPU pipeline probe

The repository contains `wasm/metal2vulkan-bridge`, a Rust/`wasm-bindgen` wrapper around pinned `steelbrain/metal2vulkan` and AIR parsing code. In addition to the compute conversion path, the browser bridge exposes `inspect_metallib()` and `compile_metallib_function()` for inspecting a precompiled Metal library and translating a selected vertex or fragment function to WGSL. The returned reflection includes stage entry points, vertex inputs, varyings, color outputs and resource bindings.

The CI probe extracts the actual Triangle sample's `.metallib` into a temporary runner directory, loads the bridge on the isolated SiLike page, and compiles `triangle_vertex` and `triangle_fragment` to WGSL in browser WASM. Both modules compile through WebGPU with zero diagnostics. The test then creates a real `GPURenderPipeline` using the reflected vertex inputs and fragment output. The observed Triangle probe used one 8,508-byte Metal library, produced 663-byte vertex WGSL and 157-byte fragment WGSL, and created a pipeline with two vertex buffers and one color target in both headless Chromium and Edge.

The test additionally calls the patched SiLike shell through its real shared-memory opcode protocol. The actual Metal functions are created via NEW_LIBRARY and NEW_FUNCTION; NEW_RENDER_PIPELINE returns a SiLike pipeline handle; then SiLike's pipelineFor() creates a WebGPU render pipeline with no validation error. Logs explicitly verify the Triangle vertex and fragment entry points. This closes the earlier gap where the browser test only called the bridge exports directly.

This proves translation and pipeline construction for the tested Triangle functions through the patched SiLike GPU shell. It does not prove that this probe itself submits a draw using real application vertex data, that every SiLike app render path uses this test pipeline, or that arbitrary Metal libraries, vertex formats, resource layouts, compositor paths or shaders are compatible. The visible SiLike sample render E2E is a separate runtime test. Unsupported formats or translator failures remain hard failures; do not substitute approximate shaders or report a compute-only success as general IPA graphics support.
