# Local SiLike runtime assets

This directory is intentionally not populated with third-party runtime binaries.

To enable the local iOS runtime host, place a locally obtained copy of the SiLike Android project's `app/src/main/assets/silike/` directory contents here. The expected layout includes `index.html`, `silike.js`, `silike.css`, `prepared.json`, `runtime/` and `root-image/`.

The RunEverything API serves these files only from the local API origin at `/ios-runtime/` and adds COOP/COEP/CORP headers needed by SharedArrayBuffer and worker isolation. The asset directory is mounted read-only in Docker. Check `GET /api/ios/runtime/health` for readiness.

The upstream notice marks the web-shell files as Apache-2.0, but does not provide an explicit license grant for the bundled runtime and system-image payloads. Those binary payloads are therefore not copied into this repository or redistributed by its installer. Obtain and use them only under terms that permit your use. Do not put personal IPA files in this directory; uploaded IPA files are stored separately in the private upload volume.

## Connect a local SiLike checkout

If you already have the SiLike-Android source checkout on this computer, copy its asset directory into this local-only folder.

PowerShell:

```powershell
New-Item -ItemType Directory -Force .\local-runtime\silike | Out-Null
Copy-Item -Path "<path-to-SiLike-Android>\app\src\main\assets\silike\*" -Destination ".\local-runtime\silike" -Recurse -Force
docker compose up -d --force-recreate api
Invoke-RestMethod http://127.0.0.1:8000/api/ios/runtime/health
```

Fedora/Linux:

```bash
mkdir -p local-runtime/silike
cp -a /path/to/SiLike-Android/app/src/main/assets/silike/. local-runtime/silike/
docker compose up -d --force-recreate api
curl -fsS http://127.0.0.1:8000/api/ios/runtime/health
```

The health response must report `"available": true`. Then select an IPA in Execute and use **Install in local iOS runtime**. The runtime page receives the IPA through the local one-time bridge. This host and handoff are implemented, but the actual runtime boot and app compatibility still require an end-to-end test on a machine with those assets and a supported browser/GPU.
