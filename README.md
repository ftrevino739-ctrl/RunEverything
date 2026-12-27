# RunEverything

Un mini escritorio web con una sola aplicación: **Execute**. El usuario elige el tipo de paquete y el archivo. Los runners `.deb` y `.exe` usan contenedores aislados; IPA, APK y DMG ya tienen adaptadores locales conectados al navegador, pero siguen pendientes las pruebas de compatibilidad en un equipo real y las funciones de aislamiento/red que se detallan abajo.

## Estado real del proyecto

- **Frontend:** mini escritorio de estilo Windows con una sola app Execute, selector de formato y archivo, controles claros inspirados en Apple, inicio/detención de sesiones, captura PNG y entrada de ratón/teclado.
- **API:** inspección de paquetes, tokens de subida de un solo uso, tokens de sesión, proxy privado al runner y limpieza de sesiones/archivos expirados. Los endpoints `.ipa` y `.apk` validan ZIP/manifiestos sin ejecutar el contenido; el endpoint `.dmg` inspecciona el trailer UDIF y su plist sin montar la imagen. También existe un host local SiLike con COOP/COEP, un puente de transferencia de un solo uso y un volumen de assets montado en solo lectura.
- **Runner:** entornos Debian y Wine separados por formato, contenedores desechables, sin red ni montajes del host, con límites de CPU/memoria/PID y límite de sesiones simultáneas. Cada sesión `.exe` crea un prefijo Wine limpio. Los instaladores se completan desde el escritorio remoto; después usa **Actualizar lista** para detectar los accesos directos instalados.
- **Escritorio:** interfaz web a pantalla completa con barra ASCII inferior, Xvfb 1280×800, Openbox y controles de ratón (movimiento, clic y arrastre) y teclado.
- **Transporte:** capturas PNG autenticadas cada ~0,7 segundos. Sigue siendo un transporte por imágenes, no VNC/WebRTC; la latencia depende del equipo y de la carga de Docker.
- **Prueba integral:** el flujo `.deb` volvió a pasar de extremo a extremo en [run 52119202270](https://github.com/ftrevino739-ctrl/RunEverything/actions/runs/52119202270): construcción, subida, instalación, descubrimiento, lanzamiento, captura PNG, entrada y limpieza. La ruta Wine/`.exe` todavía no está certificada: Docker Engine 29.4.3 pasa la comprobación de versión y las pruebas unitarias, pero `wineboot` devuelve `socket(AF_UNIX, SOCK_STREAM) = -1 ENOSYS`. Se añadió un probe independiente de AF_UNIX al E2E para distinguir un bloqueo general del perfil de seguridad de un fallo específico de Wine; no se desactiva seccomp.
- **Formatos ejecutables principales:** `.deb` y `.exe` en runners separados. **IPA:** recepción segura, servidor SiLike aislado y transferencia de un solo uso conectados; el instalador local valida estructura, manifiesto, hashes, WASM y partes de la imagen antes de marcar los recursos como listos. CI ya arranca SiLike Home, compila los tres módulos WASM y lanza la muestra Triangle. Se añadió un puente Rust/WASM Metal AIR→SPIR-V: el parser AIR ya compila en CI, pero el puente completo aún se está validando y falta SPIR-V→WGSL y la integración con el compositor. La renderización sigue sin estar demostrada. Por tanto, todavía no se ha demostrado una IPA visible e interactiva. **APK:** agente local de Android conectado a Execute; descarga el APK con una capacidad de un solo uso, arranca un único AVD, instala el paquete, abre su actividad y transmite capturas PNG y controles táctiles/teclado. La red permanece desactivada por defecto y existe un modo explícito `--allow-network`; aún falta un firewall de salida por proceso/broker para aislar los destinos accesibles. Las pruebas de CI ahora cubren además la autenticación del token de sesión. **DMG:** agente local Fedora/Darling conectado a Execute; monta la imagen en solo lectura, lista bundles `.app` y puede mostrar el escritorio Xvfb con capturas y entrada. La apertura requiere confirmación explícita: Darling no es un sandbox, por lo que solo deben usarse imágenes de confianza. Las pruebas de CI cubren ahora la autenticación del token de sesión y la autorización explícita de lanzamiento. Los instaladores `.pkg` no se ejecutan automáticamente.

## Ejecutar gratis desde Windows 11

1. Instala [Docker Desktop para Windows](https://www.docker.com/products/docker-desktop/). Para ejecutar `.exe` con Wine, usa Docker Engine **29.4.3 o posterior** como versión mínima de prueba. Importante: esa versión no garantiza todavía el arranque; CI sigue detectando `wine: socket : Function not implemented` incluso con 29.4.3. El diagnóstico de syscall está en curso. No desactives seccomp como solución.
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

En Fedora, si Docker aún no está instalado, el script muestra los comandos para instalarlo y habilitarlo. Para ejecutar `.exe` con Wine, mantén Docker Engine en **29.4.3 o posterior** como línea base, pero ten presente que el E2E de CI aún falla con `wine: socket : Function not implemented` incluso en 29.4.3. No uses `seccomp=unconfined`. La primera construcción descarga imágenes y puede tardar; después el inicio es local y no requiere pagar hosting. Consulta [la guía local y de self-hosting](docs/self-hosting.md).

## Agentes locales de formatos Apple y Android

Los agentes se ejecutan fuera de Docker en tu propio equipo y solo escuchan en `127.0.0.1`. No publiques sus puertos.

**Android/APK (Windows 11 o Fedora):** primero prepara el SDK y el AVD una sola vez:

```bash
python scripts/install-android-runtime.py
```

Después, en otra terminal, inicia el agente con la red desactivada (valor predeterminado):

```bash
python scripts/android-host-agent.py
```

El agente usa `http://127.0.0.1:8000` para consumir el token de subida, escucha en `127.0.0.1:8011` y acepta el origen oficial de GitHub Pages. Solo se permite un AVD activo. Las sesiones se cierran tras 15 minutos sin interacción o una hora de duración máxima.

Para apps que necesitan Internet, activa la red de forma explícita:

```bash
python scripts/android-host-agent.py --allow-network
```

En Fedora, si usas el lanzador combinado, primero detén los servicios y vuelve a iniciarlos con:

```bash
scripts/runeverything-host.sh stop
RUNEVERYTHING_ANDROID_ALLOW_NETWORK=1 scripts/runeverything-host.sh start
```

Con esta opción el agente activa Wi-Fi y datos móviles dentro del invitado. **No hay todavía un firewall de salida por proceso ni un broker que limite destinos:** la app puede comunicarse con la red a la que tenga acceso el emulador. Úsalo únicamente con APK de confianza y evita introducir credenciales importantes en aplicaciones desconocidas. La opción permanece desactivada por defecto.

**DMG (Fedora con Darling):** instala Darling y las herramientas de escritorio `Xvfb`, `xdotool`, `xwd` e ImageMagick; después inicia:

```bash
python scripts/dmg-host-agent.py
```

El agente escucha en `127.0.0.1:8012`, crea un display Xvfb privado y monta el DMG en solo lectura. Selecciona un bundle `.app` y confirma explícitamente antes de abrirlo. Las sesiones se cierran tras 15 minutos sin interacción o una hora de duración máxima. Darling ejecuta el programa con los permisos de tu usuario y no ofrece el aislamiento de una VM; nunca abras imágenes desconocidas. Los `.pkg` quedan sin instalar. La ruta DMG solo está implementada para Fedora/Linux con Darling; no es un runtime macOS nativo.

**IPA:** en Windows, ejecuta `scripts/Install-SiLikeRuntime.ps1` desde PowerShell y acepta la descarga local de los recursos. El runtime permanece en `local-runtime/silike`, fuera de Git. Cuando la API local informe `available=true`, Execute transfiere la IPA al selector del runtime mediante un token de un solo uso. Que SiLike arranque no garantiza compatibilidad de cada app ni acceso a Internet invitado.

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

El orden de desarrollo es:

1. **Apple `.ipa`.** SiLike Home ya arranca en Chromium headless CI; compila sus tres módulos WASM, crea un dispositivo WebGPU, accede a OPFS y lanza Triangle. El render sigue bloqueado por funciones Metal AIR que no llegan a convertirse en shaders válidos. Se añadió un wrapper `wasm-bindgen` para llamar desde JavaScript al traductor Metal AIR→SPIR-V; su compilación CI está pendiente y aún falta convertir SPIR-V a WGSL, conectarlo al compositor SiLike y verificar un frame estable y controles. No es iOS nativo y no se promete compatibilidad con Roblox.
2. **Android `.apk`.** Upload/inspección, SDK/AVD bootstrap y agente local de loopback conectados a Execute; CI ya ha arrancado Android 17 en una VM, instalado/abierto un APK firmado de prueba y verificado en pantalla una biblioteca JNI ARM64. El agente instala, lanza, captura PNG y transmite entrada. La red tiene un opt-in explícito, pero no sustituye a un firewall/broker de egress.
3. **macOS `.dmg`.** Upload/inspección UDIF, agente Fedora/Darling de loopback, montaje read-only, catálogo `.app`, display Xvfb y puente PNG/entrada están conectados. Falta probarlo con DMGs reales en Fedora y confirmar la estabilidad gráfica. Darling no es un sandbox: solo imágenes y apps de confianza. La ruta nativa Mac/Virtualization.framework sigue separada. iDroid continúa siendo una alternativa experimental para hosts ARM64/Apple Silicon, no para el PC x86-64 actual.
4. **Fedora/Linux `.rpm`.** Añadir un adaptador con imagen Fedora independiente, DNF/RPM, resolución de dependencias, escritorio, pantalla/controles y limpieza de sesión. No ejecutar scripts RPM en el host.
5. **Flatpak `.flatpak` / referencias Flatpak.** Investigar un runtime Flatpak dedicado. Requiere runtimes OSTree, bubblewrap, portales, D-Bus y permisos; no se tratará como un archivo que se pueda instalar dentro del contenedor Debian actual. Primero decidir si la ruta será un host agent local o un sandbox Fedora especializado.

Los formatos actuales `.deb` y `.exe` permanecen separados. Cada sistema tendrá su adaptador, su ciclo de vida y su política de red. No se reutilizará Wine o Debian como si fueran iOS, Android o macOS. Las imágenes de sistema se descargarán bajo demanda desde sus proveedores cuando sus licencias y los requisitos técnicos lo permitan; no se subirán a GitHub Pages ni se incluirán en el repositorio.
