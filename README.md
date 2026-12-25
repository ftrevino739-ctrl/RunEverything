# RunEverything

Un mini escritorio web con una sola aplicación: **Execute**. El usuario elige el tipo de paquete y el archivo; el motor abre la aplicación en un escritorio remoto aislado. Los formatos `.deb` y `.exe` están implementados actualmente.

## Estado real del proyecto

- **Frontend:** mini escritorio de estilo Windows con una sola app Execute, selector de formato y archivo, controles claros inspirados en Apple, inicio/detención de sesiones, captura PNG y entrada de ratón/teclado.
- **API:** inspección de paquetes, tokens de subida de un solo uso, tokens de sesión, proxy privado al runner y limpieza de sesiones/archivos expirados. Los endpoints `.ipa` y `.apk` validan ZIP/manifiestos sin ejecutar el contenido; el endpoint `.dmg` inspecciona el trailer UDIF y su plist sin montar la imagen. También existe un host local SiLike con COOP/COEP, un puente de transferencia de un solo uso y un volumen de assets montado en solo lectura.
- **Runner:** entornos Debian y Wine separados por formato, contenedores desechables, sin red ni montajes del host, con límites de CPU/memoria/PID y límite de sesiones simultáneas. Cada sesión `.exe` crea un prefijo Wine limpio. Los instaladores se completan desde el escritorio remoto; después usa **Actualizar lista** para detectar los accesos directos instalados.
- **Escritorio:** interfaz web a pantalla completa con barra ASCII inferior, Xvfb 1280×800, Openbox y controles de ratón (movimiento, clic y arrastre) y teclado.
- **Transporte:** capturas PNG autenticadas cada ~0,7 segundos. Sigue siendo un transporte por imágenes, no VNC/WebRTC; la latencia depende del equipo y de la carga de Docker.
- **Prueba integral:** CI construye las imágenes, levanta API y runner con Docker Compose, sube e instala un `.deb`, descubre y lanza XTerm, captura PNG, envía clic/texto/tecla y detiene la sesión. El flujo Wine compila un ejecutable PE de prueba, lo sube, inicializa Wine, lanza la aplicación y verifica la captura PNG. [Última ejecución integral correcta](https://github.com/ftrevino739-ctrl/RunEverything/actions/runs/51639192458).
- **Formatos ejecutables:** `.deb` y `.exe` mediante Wine. **IPA:** recepción/validación segura, host local aislado y transferencia autenticada hacia el selector de instalación de SiLike implementados. El runtime y la imagen de sistema no se distribuyen en este repositorio. Para prepararlos en tu propio equipo Windows existe `scripts/Install-SiLikeRuntime.ps1`: descarga una instantánea fijada de SiLike, solicita confirmación, verifica los fragmentos SHA-256 y deja los recursos en `local-runtime/silike` sin agregarlos a Git. Como los términos de los binarios no están aclarados, no los redistribuyas. Aún falta verificar el arranque real, instalación y lanzamiento de una IPA de prueba. **APK:** carga e inspección del manifiesto binario implementadas; se añadieron el instalador local de Android 17 API 37 desde Google y un smoke runner para un AVD. Aún falta conectar el emulador al gateway web, el vídeo/controles y el broker de red. **DMG:** carga e inspección UDIF implementadas; hay un helper local Fedora/Darling con montaje read-only y confirmación de apertura, pero aún no está conectado a las sesiones web y Darling mantiene soporte GUI experimental.

## Ejecutar gratis desde Windows 11

1. Instala [Docker Desktop para Windows](https://www.docker.com/products/docker-desktop/).
2. Durante la instalación usa el motor WSL 2. En Docker Desktop, espera a que aparezca **Engine running**.
3. Abre PowerShell y ejecuta:

```powershell
git clone https://github.com/ftrevino739-ctrl/RunEverything.git
cd RunEverything
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
.\scripts\install-local.ps1
```

El instalador crea secretos locales, construye los entornos Debian/Wine y levanta la API en `127.0.0.1:8000`. Para los siguientes arranques, haz doble clic en `Start-RunEverything.cmd`: intenta iniciar Docker Desktop minimizado, levanta el motor local y abre [RunEverything](https://ftrevino739-ctrl.github.io/RunEverything/) automáticamente. Docker sigue instalado y activo en segundo plano, pero no necesitas abrir su ventana manualmente. La primera construcción descarga imágenes y puede tardar; no se paga hosting. No publiques el puerto 8000 ni compartas el archivo `.env`.

## Ejecutar gratis desde Fedora/Linux

La página de GitHub Pages no necesita un servidor alquilado. Para ejecutar programas, tu equipo debe aportar el motor local. En Fedora/Linux, clona este repositorio y ejecuta:

```bash
bash scripts/install-local.sh
```

El instalador crea secretos locales, construye los entornos Debian/Wine y levanta la API en `127.0.0.1:8000`. Después abre [RunEverything](https://ftrevino739-ctrl.github.io/RunEverything/); la web detecta el motor local automáticamente. No publiques el puerto ni compartas el archivo `.env`.

En Fedora, si Docker aún no está instalado, el script muestra los comandos para instalarlo y habilitarlo. La primera construcción descarga imágenes y puede tardar; después el inicio es local y no requiere pagar hosting. Consulta [la guía local y de self-hosting](docs/self-hosting.md).

## Desarrollo local

API sin runner:

```bash
cd backend
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload
```

Pruebas de backend:

```bash
pip install -r backend/requirements-dev.txt
PYTHONPATH=backend pytest backend/tests
```

Pruebas del cliente web:

```bash
node --check frontend/app.js
node --check frontend/session-api.js
node --test frontend/tests/*.test.cjs
```

## Seguridad y límites

Los paquetes Debian pueden ejecutar scripts durante su instalación y los ejecutables Windows pueden ejecutar código arbitrario. Ambos se procesan únicamente dentro de contenedores desechables sin red, sin volúmenes del host, sin puertos publicados y con recursos limitados. Wine crea un prefijo independiente por sesión; no es una VM ni un Windows nativo y no garantiza compatibilidad. No incluye un kernel Windows ni controladores Windows: programas con anti-cheat, drivers, DRM, dependencias .NET/COM específicas o servicios del sistema pueden no funcionar. La red de cada sesión está deshabilitada.

El runner monta el socket Docker en el host; quien controle ese servicio puede obtener privilegios equivalentes a root en el host. Mantén el runner en la red privada, restringe el acceso al host y no publiques su puerto.

Los tokens de capacidad no equivalen a cuentas de usuario. Aún faltan autenticación de usuarios, cuotas por persona, límites de abuso, facturación, cuotas de disco y endurecimiento para producción multiusuario. No abras el servicio a tráfico público sin esas medidas. Consulta [self-hosting y seguridad](docs/self-hosting.md), [contrato de API](docs/backend-api.md) y [arquitectura del runner](docs/deb-runner-implementation.md).

## Roadmap de formatos

El siguiente desarrollo de compatibilidad se hará en este orden:

1. **Apple `.ipa` — prioridad actual.** Integrar un runtime compatible con iOS basado en SiLike, primero con IPA de prueba sin cifrar. Después se investigarán red, APIs Darwin/CFNetwork y compatibilidad de aplicaciones complejas. No equivale a ejecutar iOS nativo y no se promete compatibilidad con Roblox.
2. **Android `.apk` — segunda prioridad.** La recepción y el análisis seguro del manifiesto ya están implementados. Falta integrar el Android Emulator como motor independiente, con un AVD aislado, ADB, vídeo/controles y política de red.
3. **macOS `.dmg` — tercera prioridad.** La investigación confirma que debe ser una ruta local en un Mac compatible. La inspección del DMG y la apertura local pueden desarrollarse por separado; la virtualización remota está sujeta a restricciones adicionales de la licencia de Apple.

Los formatos existentes `.deb` y `.exe` permanecen disponibles. Cada formato nuevo tendrá su propio runtime, validación de archivos y pruebas; no se reutilizará el contenedor Wine o Debian como si fuera un sistema operativo distinto.
