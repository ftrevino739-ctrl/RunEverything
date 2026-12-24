# Local SiLike runtime assets

This directory is intentionally not populated with third-party runtime binaries.

To enable the local iOS runtime host, place a locally obtained copy of the SiLike Android project's `app/src/main/assets/silike/` directory contents here. The expected layout includes `index.html`, `silike.js`, `silike.css`, `prepared.json`, `runtime/` and `root-image/`.

The RunEverything API serves these files only from the local API origin at `/ios-runtime/` and adds COOP/COEP/CORP headers needed by SharedArrayBuffer and worker isolation. The asset directory is mounted read-only in Docker. Check `GET /api/ios/runtime/health` for readiness.

The upstream notice marks the web-shell files as Apache-2.0, but does not provide an explicit license grant for the bundled runtime and system-image payloads. Those binary payloads are therefore not copied into this repository or redistributed by its installer. Obtain and use them only under terms that permit your use. Do not put personal IPA files in this directory; uploaded IPA files are stored separately in the private upload volume.
