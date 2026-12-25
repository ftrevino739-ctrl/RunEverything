# iOS runtime — networking and execution follow-up

## Current boundary

SiLike's browser shell performs its own fetch requests for the preparation manifest, sample catalogue and sample IPA. Those requests are not a guest-app network stack. The SiLike Android README itself lists missing Darwin/CFNetwork APIs such as CFHTTPMessage*, AudioToolbox graph APIs and NSOperationQueue as causes of apps that may install or start but remain on a white screen.

The current RunEverything integration does not prove guest Internet access. Do not change Docker network_mode=none to bridge and do not expose the host network or local API to an uploaded guest app.

## Staged plan

1. Offline baseline. Boot the local isolated origin, verify crossOriginIsolated, install an unencrypted sample IPA, launch it, then verify canvas and touch/mouse input.
2. Runtime audit. When the local payload exists on the Windows host, inspect WebAssembly imports and the guest compatibility layer. Build a symbol-to-test matrix from APIs actually used; do not implement guessed CFNetwork functions.
3. HTTP(S) first. Implement only the guest-side Foundation/CFNetwork calls demonstrated by controlled sample apps: URL/request parsing, connection lifecycle, headers, redirects, TLS validation, cancellation and callbacks/queues.
4. Host broker. Keep the guest in its isolated browser origin. Route traffic through authenticated, per-session channels to a local broker with DNS/IP egress checks. Deny loopback, private, link-local and metadata ranges; enforce connection, bandwidth, rate and time limits.
5. More protocols. Add WebSocket and streaming only when demanded by observed imports. UDP/datagrams are a separate milestone and may require a host transport or a browser-supported WebTransport/WebRTC path. Browser WASM does not gain unrestricted raw TCP/UDP sockets.
6. Real app validation. Test a controlled HTTPS endpoint, then a small app requiring sign-in, before attempting complex apps. HTTPS success is not proof of Roblox support; games may require UDP/realtime, platform APIs, graphics and anti-tamper behavior beyond the implemented surface.

## Done criteria

Report separate results for runtime boot, IPA installation, app launch, rendering/input, HTTPS, WebSocket and UDP. Do not mark iOS Internet or application compatibility complete until repeatable end-to-end tests pass.

## Reference

SiLike-Android source and README: https://github.com/rippleicethorn/SiLike-Android


## Current local browser integration

The pinned SiLike asset installer is now cross-platform (`scripts/install-silike-runtime.py`) and validates the complete runtime tree, WebAssembly headers, root-image manifest, every encoded SHA-256 and every decoded gzip part before replacing the local payload. The API readiness endpoint applies matching size and decompression bounds. GitHub Actions downloads the pinned upstream payload into its ephemeral runner and checks the real API readiness response; it does not commit or redistribute the system image.

The IPA handoff now streams the one-time download into the SiLike file input, reports byte/percentage progress, verifies the declared transfer length, enforces a 512 MB limit and refuses to proceed without cross-origin isolation and SharedArrayBuffer. A blocked popup no longer discards the one-time upload capability.

This validates the local browser handoff, not arbitrary iOS app compatibility. A real IPA still needs a host-side SiLike launch test, and guest CFNetwork/Internet support remains a separate unfinished compatibility layer.
