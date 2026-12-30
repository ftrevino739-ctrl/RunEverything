# Local SiLike runtime assets

This directory is intentionally not populated with third-party runtime binaries.

To enable the local iOS runtime host, populate this directory with a local copy of the SiLike Android project's `app/src/main/assets/silike/` resources. The expected layout includes `index.html`, `silike.js`, `silike.css`, `prepared.json`, `runtime/` and `root-image/`.

The RunEverything API serves these files only from the local API origin at `/ios-runtime/` and adds COOP/COEP/CORP headers needed by SharedArrayBuffer and worker isolation. The asset directory is mounted read-only in Docker. Check `GET /api/ios/runtime/health` for readiness.

The upstream notice marks the web-shell files as Apache-2.0, but does not provide an explicit license grant for the bundled runtime and system-image payloads. Those binary payloads are therefore not copied into this repository or redistributed by its installer. Obtain and use them only under terms that permit your use. Do not put personal IPA files in this directory; uploaded IPA files are stored separately in the private upload volume.

## Windows: obtener los recursos automáticamente

Desde PowerShell, situado en la carpeta raíz de RunEverything, ejecuta:

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
.\scripts\Install-SiLikeRuntime.ps1
```

El script descarga el ZIP de SiLike desde un commit concreto, extrae únicamente los assets del runtime, obtiene el puente Metal AIR desde una release validada de RunEverything, aplica el parche de integración a `gpu.js`, comprueba sus exportaciones, valida las cabeceras WASM y verifica los 40 fragmentos de la imagen del sistema mediante SHA-256. Requiere Python 3 disponible en `PATH` para ejecutar `scripts/patch-silike-gpu.py`. Solicita confirmación antes de descargar y, por defecto, intenta recrear la API y consultar su endpoint de salud. No requiere clonar SiLike por separado ni subir los recursos al chat.

La descarga es local y no incorpora los binarios a RunEverything. El repositorio upstream no declara una licencia para el conjunto del runtime y de la imagen; el script no concede derechos de uso ni redistribución. No publiques ni redistribuyas estos archivos hasta confirmar los términos aplicables.

## Fedora/Linux y otros sistemas con Python 3

Desde la carpeta raíz de RunEverything:

```bash
python3 scripts/install-silike-runtime.py
docker compose up -d --force-recreate api
curl -fsS http://127.0.0.1:8000/api/ios/runtime/health
```

El instalador Python también funciona en Windows y macOS. Pide escribir `DESCARGAR`, descarga el mismo commit fijado, obtiene la misma release Metal AIR, aplica el mismo parche a `gpu.js` y valida cada archivo antes de sustituir la carpeta local. Usa `--yes` solo si quieres confirmar sin interacción y `--skip-api-check` si todavía no has iniciado la API.

The health response must report `"available": true`. Then select an IPA in Execute and use **Install in local iOS runtime**. The runtime page receives the IPA through the local one-time bridge. CI currently boots SiLike in headless Chromium and headless Windows Edge, installs and runs the Triangle sample, verifies guest input, session isolation, restore, clear and idle expiry; the Windows job also verifies this PowerShell installer and local API health. The same full browser guest flow still needs acceptance on the user's own Windows host/browser, and the Triangle result does not imply that arbitrary IPA files are compatible.
