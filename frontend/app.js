(() => {
  "use strict";

  const $ = (selector) => document.querySelector(selector);
  const fileInput = $("#file");
  const dropzone = $("#dropzone");
  const status = $("#status");
  const packageStatus = $("#package-status");
  const packageCard = $("#package-card");
  const sessionPanel = $("#session");
  const desktopFrame = $("#desktop-frame");
  const desktopImage = $("#desktop-screen");
  const desktopPlaceholder = $("#desktop-placeholder");
  const appSelect = $("#applications");
  const executeDialog = $("#execute-dialog");
  const fileTypeSelect = $("#file-type");
  const runFileButton = $("#run-file");
  const localIpaConnectButton = $("#connect-local-ipa");
  const browserIpaLink = $("#run-ipa-browser");

  const API_BASE = String(window.RUNEVERYTHING_API_URL || "").replace(/\/+$/, "");
  const LOCAL_IPA_API_BASE = "http://127.0.0.1:8000";

  let selectedFile = null;
  let apiConnected = false;
  let apiCheckSequence = 0;
  let client = null;
  let uploadInfo = null;
  let ipaRuntimeAvailable = false;
  let screenTimer = null;
  let screenUrl = null;
  let screenBusy = false;
  let sessionActive = false;
  let sessionStarting = false;

  function setStatus(message, kind = "") {
    status.textContent = message;
    packageStatus.textContent = message;
    status.dataset.kind = kind;
    packageStatus.dataset.kind = kind;
  }

  function apiBaseForCurrentFormat() {
    return API_BASE || (fileTypeSelect.value === "ipa" ? LOCAL_IPA_API_BASE : "");
  }

  function newClient() {
    return new RunEverythingSessionClient({ baseUrl: apiBaseForCurrentFormat() });
  }

  async function loopbackPermissionState() {
    if (!navigator.permissions?.query) return "prompt";
    try {
      // Only loopback-network authorizes 127.0.0.1. A local-network grant
      // covers LAN addresses, not loopback, so never use it as a substitute.
      const permission = await navigator.permissions.query({ name: "loopback-network" });
      return permission.state;
    } catch (_) {
      // Browsers without this permission name must still require a user gesture.
      return "prompt";
    }
  }

  async function checkRemoteRuntime({ connectLocal = false } = {}) {
    const indicator = $("#connection-state");
    const sequence = ++apiCheckSequence;
    const selectedFormat = fileTypeSelect.value;

    // Browser-only IPA mode is the default when no remote API is configured.
    // The embedded Web Sim Studio reads the selected IPA directly in this browser;
    // this path deliberately does not contact loopback, PowerShell or Docker.
    const browserOnlyIpa = selectedFormat === "ipa" && !API_BASE;
    browserIpaLink.hidden = selectedFormat !== "ipa";
    dropzone.hidden = browserOnlyIpa;
    runFileButton.hidden = browserOnlyIpa;
    if (browserOnlyIpa) {
      apiConnected = false;
      localIpaConnectButton.hidden = true;
      indicator.dataset.state = "online";
      indicator.dataset.runner = "ready";
      indicator.querySelector("span").textContent = "Motor IPA del navegador";
      setStatus(
        "El motor IPA se ejecuta en el navegador. Abre el motor y selecciona allí tu archivo; no se usa API local, PowerShell, Docker ni localhost.",
        "success",
      );
      fileInput.disabled = true;
      runFileButton.disabled = true;
      return;
    }

    const localIpaOnly = false;
    const apiBase = API_BASE;

    if (!apiBase) {
      apiConnected = false;
      localIpaConnectButton.hidden = true;
      indicator.dataset.state = "offline";
      indicator.dataset.runner = "offline";
      indicator.querySelector("span").textContent = "API remota sin configurar";
      setStatus("Esta selección necesita una API remota. La conexión local está limitada al formato IPA.", "error");
      fileInput.disabled = true;
      runFileButton.disabled = true;
      return;
    }

    if (localIpaOnly && !connectLocal) {
      const permissionState = await loopbackPermissionState();
      if (sequence !== apiCheckSequence) return;
      if (permissionState !== "granted") {
        apiConnected = false;
        localIpaConnectButton.hidden = false;
        localIpaConnectButton.disabled = permissionState === "denied";
        indicator.dataset.state = "offline";
        indicator.dataset.runner = "offline";
        indicator.querySelector("span").textContent = permissionState === "denied"
          ? "Permiso de red local bloqueado"
          : "API IPA local pendiente";
        setStatus(
          permissionState === "denied"
            ? "Chrome/Edge bloqueó el permiso Loopback network. Permite el acceso a red local en la configuración del sitio y recarga esta página para volver a comprobar el permiso."
            : "Pulsa “Conectar API local”. Chrome/Edge solicitará permiso para que GitHub Pages acceda a la API de este PC. Aún no se ha enviado ninguna solicitud a localhost.",
          permissionState === "denied" ? "error" : "info",
        );
        fileInput.disabled = true;
        runFileButton.disabled = true;
        return;
      }
    }

    if (localIpaOnly) {
      localIpaConnectButton.hidden = true;
      localIpaConnectButton.disabled = false;
    } else {
      localIpaConnectButton.hidden = true;
    }

    try {
      // When connectLocal is true, this fetch is the first local-network request
      // and runs synchronously from the user's button gesture so the browser can prompt.
      const response = await fetch(`${apiBase}/api/health`, { cache: "no-store" });
      if (!response.ok) throw new Error("API no disponible");
      const health = await response.json();
      if (sequence !== apiCheckSequence) return;

      const runnerReady = health.execution === "session-gateway" && health.status === "ok";
      apiConnected = true;
      indicator.dataset.state = "online";
      indicator.dataset.runner = runnerReady ? "ready" : "offline";

      if (localIpaOnly) {
        indicator.querySelector("span").textContent = "API IPA local conectada";
        setStatus(
          "API IPA local conectada. La inspección y SiLike funcionan sin Docker ni hosting de pago; instala los recursos SiLike en este PC para abrir IPAs.",
          "success",
        );
        fileInput.disabled = false;
        runFileButton.disabled = false;
        return;
      }

      indicator.querySelector("span").textContent = runnerReady ? "Servidor remoto listo" : "API remota conectada";
      setStatus(runnerReady
        ? "Servidor remoto listo. Abre Execute para elegir un paquete."
        : "API remota conectada, pero el runner todavía no está listo.",
        runnerReady ? "success" : "info");
      fileInput.disabled = false;
      runFileButton.disabled = !["ipa", "apk", "dmg"].includes(selectedFormat) && !runnerReady;
    } catch (_) {
      if (sequence !== apiCheckSequence) return;
      apiConnected = false;
      indicator.dataset.state = "offline";
      indicator.dataset.runner = "offline";
      indicator.querySelector("span").textContent = localIpaOnly ? "API IPA local desconectada" : "Servidor remoto desconectado";
      setStatus(
        localIpaOnly
          ? "No se encontró la API IPA en este PC. Abre GitHub Pages en tu Windows y ejecuta .\\scripts\\Start-IPA-Local.ps1. En un iPad, 127.0.0.1 apunta al iPad, no al PC."
          : "No se pudo conectar con el servidor remoto de RunEverything.",
        "error",
      );
      localIpaConnectButton.hidden = !localIpaOnly;
      localIpaConnectButton.disabled = false;
      fileInput.disabled = true;
      runFileButton.disabled = true;
    }
  }

  localIpaConnectButton.addEventListener("click", () => {
    if (localIpaConnectButton.disabled || API_BASE || fileTypeSelect.value !== "ipa") return;
    localIpaConnectButton.disabled = true;
    void checkRemoteRuntime({ connectLocal: true });
  });

  function openExecute() { if (!executeDialog.open) executeDialog.showModal(); }
  $("#execute-shortcut").addEventListener("click", openExecute);
  $("#taskbar-execute").addEventListener("click", openExecute);
  $("#close-dialog").addEventListener("click", () => executeDialog.close());
  $("#cancel-execute").addEventListener("click", () => executeDialog.close());
  $("#execute-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const file = fileInput.files?.[0];
    if (!file) { setStatus("Choose a file first.", "error"); return; }
    executeDialog.close();
    selectFile(file);
  });
  fileTypeSelect.addEventListener("change", () => {
    const type = fileTypeSelect.value;
    const uploadable = ["deb", "exe", "ipa", "apk", "dmg"].includes(type);
    const executable = ["deb", "exe"].includes(type);
    const labels = { exe: "Choose a .exe file", deb: "Choose a .deb file", apk: "Choose a .apk file for inspection", ipa: "Choose an .ipa file for validation", dmg: "Choose a .dmg file for inspection" };
    $("#file-picker-title").textContent = labels[type];
    const captions = {
      ipa: "Abre el motor IPA del navegador y selecciona allí un IPA ARM64 sin cifrar de hasta 128 MiB. El archivo se procesa en el navegador; no se sube a una API local.",
      apk: "The APK is validated and can be installed in one local Android Emulator session when the host agent is running.",
      dmg: "The DMG is validated and mounted read-only in local Darling. Only open trusted apps; Darling is not a sandbox.",
      deb: "or drag and drop it here · up to 512 MB",
      exe: "or drag and drop it here · up to 512 MB",
    };
    $("#file-picker-caption").textContent = uploadable
      ? captions[type]
      : "This format is not available in the current build yet.";
    fileInput.accept = `.${type}`;
    fileInput.value = "";
    runFileButton.disabled = !uploadable || !apiConnected
      || (executable && $("#connection-state").dataset.runner !== "ready");
    void checkRemoteRuntime();
  });

  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    $("#file-picker-title").textContent = file.name;
    $("#file-picker-caption").textContent = formatBytes(file.size);
    const format = fileTypeSelect.value;
    runFileButton.disabled = !apiConnected
      || !["deb", "exe", "ipa", "apk", "dmg"].includes(format)
      || (["deb", "exe"].includes(format) && $("#connection-state").dataset.runner !== "ready");
  });

  for (const eventName of ["dragenter", "dragover"]) {
    dropzone.addEventListener(eventName, (event) => {
      event.preventDefault();
      dropzone.classList.add("dragging");
    });
  }
  for (const eventName of ["dragleave", "drop"]) {
    dropzone.addEventListener(eventName, (event) => {
      event.preventDefault();
      dropzone.classList.remove("dragging");
    });
  }
  dropzone.addEventListener("drop", (event) => {
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    const transfer = new DataTransfer();
    transfer.items.add(file);
    fileInput.files = transfer.files;
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
  });

  function selectFile(file) {
    const expectedExtension = fileTypeSelect.value;
    if (!new RegExp("\\." + expectedExtension + "$", "i").test(file.name)
      || !["deb", "exe", "ipa", "apk", "dmg"].includes(expectedExtension)) {
      setStatus("Selecciona un archivo que coincida con el formato elegido.", "error");
      return;
    }
    if (file.size === 0 || file.size > 512 * 1024 * 1024) {
      setStatus("El archivo está vacío o supera el límite de 512 MB.", "error");
      return;
    }
    if (sessionActive || sessionStarting) {
      setStatus("Detén la sesión actual antes de seleccionar otro paquete.", "error");
      return;
    }
    selectedFile = file;
    uploadInfo = null;
    ipaRuntimeAvailable = false;
    packageCard.hidden = true;
    $("#package-name").textContent = file.name;
    $("#package-size").textContent = formatBytes(file.size);
    $("#metadata").replaceChildren();
    $("#start-session").disabled = false;
    setStatus("File selected. Starting its isolated environment…");
    void startSession();
  }

  function formatBytes(bytes) {
    if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function renderMetadata(metadata = {}) {
    const labels = {
      Version: "Versión",
      Architecture: "Arquitectura",
      Maintainer: "Responsable",
      "Installed-Size": "Tamaño instalado",
      Depends: "Dependencias",
      Runtime: "Entorno",
      Isolation: "Aislamiento",
      Compatibility: "Compatibilidad",
      Description: "Descripción",
      "Bundle Identifier": "Identificador de paquete",
      "App Name": "Aplicación",
      Build: "Compilación",
      "Minimum iOS": "iOS mínimo",
      Executable: "Ejecutable",
      Encryption: "Cifrado",
      "Code Signature": "Firma de código",
      "Provisioning Profile": "Perfil de aprovisionamiento",
      "Uses Metal": "Utiliza Metal",
      "Uses SwiftUI": "Utiliza SwiftUI",
      "Graphics Compatibility": "Compatibilidad gráfica",
      "Mach-O Format": "Formato Mach-O",
      "Mach-O iOS Minimum": "iOS mínimo del binario",
      "Mach-O SDK": "SDK de compilación",
      "Linked Libraries": "Bibliotecas enlazadas",
      "App Extensions": "Extensiones de la app",
      "Extension Names": "Nombres de extensiones",
      Archive: "Archivo",
      Execution: "Ejecución",
      Package: "Paquete Android",
      "Version Code": "Código de versión",
      "Minimum Android API": "Android mínimo",
      "Target Android API": "Android objetivo",
      "Package Type": "Tipo de APK",
      Manifest: "Manifiesto",
      "DEX Files": "Archivos DEX",
      "Native ABIs": "ABI nativas",
      "Native Libraries": "Bibliotecas nativas",
      "Native ELF Architectures": "Arquitectura ELF",
      "16 KB ELF Alignment": "Compatibilidad con páginas de 16 KB",
      "Internet Permission": "Permiso de Internet",
      "Requested Permissions": "Permisos solicitados",
      Container: "Contenedor",
      "UDIF Version": "Versión UDIF",
      "Image Variant": "Variante de imagen",
      "Logical Size": "Tamaño lógico",
      Partitions: "Particiones",
      "Partition Names": "Nombres de partición",
      "Block Map": "Mapa de bloques",
    };
    const list = $("#metadata");
    list.replaceChildren();
    for (const [key, label] of Object.entries(labels)) {
      if (!metadata[key]) continue;
      const term = document.createElement("dt");
      const value = document.createElement("dd");
      term.textContent = label;
      value.textContent = metadata[key];
      list.append(term, value);
    }
  }

  $("#start-session").addEventListener("click", () => {
    if (fileTypeSelect.value === "ipa") {
      launchIpaRuntime();
    } else if (fileTypeSelect.value === "apk") {
      void startAndroidSession();
    } else if (fileTypeSelect.value === "dmg") {
      void startDmgSession();
    } else {
      startSession();
    }
  });



  async function startDmgSession() {
    if (!selectedFile || !uploadInfo?.id || !client?.uploadToken || sessionStarting || sessionActive) return;
    sessionStarting = true;
    $("#start-session").disabled = true;
    try {
      const health = await client.dmgRuntimeHealth();
      if (!health.available) {
        throw new Error((health.missing || ["Darling no está preparado."]).join(", "));
      }
      setStatus("Transfiriendo el DMG y montándolo en solo lectura dentro de Darling…");
      await client.createDmgSession(uploadInfo.id);
      sessionActive = true;
      packageCard.hidden = true;
      sessionPanel.hidden = false;
      $("#session-title").textContent = selectedFile.name;
      $("#session-state").textContent = "Darling · imagen montada en solo lectura";
      await loadApplications();
      await refreshScreen();
      scheduleScreenRefresh();
      if (appSelect.disabled) {
        setStatus("DMG montado en solo lectura, pero no contiene un bundle .app compatible. Los instaladores .pkg no se ejecutan automáticamente.", "info");
      } else {
        setStatus("DMG montado. Selecciona una aplicación y pulsa Open; RunEverything pedirá confirmación antes de ejecutarla.", "success");
      }
    } catch (error) {
      if (client?.sessionId) {
        try { await client.stop(); } catch (_) { client.clear(); }
      } else if (client) {
        client.clear();
      }
      sessionActive = false;
      sessionPanel.hidden = true;
      packageCard.hidden = false;
      $("#start-session").disabled = false;
      setStatus(error.message || "No se pudo montar el DMG con Darling.", "error");
    } finally {
      sessionStarting = false;
    }
  }

  async function startAndroidSession() {
    if (!selectedFile || !uploadInfo?.id || !client?.uploadToken || sessionStarting || sessionActive) return;
    sessionStarting = true;
    $("#start-session").disabled = true;
    try {
      const health = await client.androidRuntimeHealth();
      if (!health.available) {
        throw new Error((health.missing || ["Android Emulator no está preparado."]).join(", "));
      }
      setStatus("Iniciando un AVD local, instalando el APK y esperando a Android…");
      const session = await client.createAndroidSession(uploadInfo.id, uploadInfo.metadata.Package);
      sessionActive = true;
      packageCard.hidden = true;
      sessionPanel.hidden = false;
      $("#session-title").textContent = selectedFile.name;
      $("#session-state").textContent = "Android Emulator · arrancando aplicación";
      await loadApplications();
      if (appSelect.disabled || !appSelect.value) {
        throw new Error("El APK se instaló, pero no se detectó una actividad de inicio.");
      }
      await client.launch(appSelect.value);
      const networkEnabled = String(session.network || "").startsWith("internet-enabled");
      setStatus(
        networkEnabled
          ? "APK instalado y abierto. El invitado tiene Internet sin filtro de salida."
          : "APK instalado y abierto en el emulador local; red del invitado desactivada.",
        networkEnabled ? "info" : "success",
      );
      await refreshScreen();
      scheduleScreenRefresh();
    } catch (error) {
      if (client?.sessionId) {
        try { await client.stop(); } catch (_) { client.clear(); }
      } else if (client) {
        client.clear();
      }
      sessionActive = false;
      sessionPanel.hidden = true;
      packageCard.hidden = false;
      $("#start-session").disabled = false;
      setStatus(error.message || "No se pudo iniciar el APK en Android Emulator.", "error");
    } finally {
      sessionStarting = false;
    }
  }

  function launchIpaRuntime() {
    if (!selectedFile || !uploadInfo?.id || !client?.uploadToken || !ipaRuntimeAvailable) return;
    const fragment = new URLSearchParams({
      ipa: uploadInfo.id,
      token: client.uploadToken,
      name: selectedFile.name,
    });
    const runtimeUrl = `${client.baseUrl}/ios-runtime/?present=readback&session=${encodeURIComponent(uploadInfo.id)}#${fragment.toString()}`;
    const runtimeWindow = window.open("about:blank", "_blank");
    if (!runtimeWindow) {
      setStatus("El navegador bloqueó la ventana de SiLike. Permite las ventanas emergentes para este sitio e inténtalo de nuevo; el archivo sigue autorizado.", "error");
      return;
    }
    runtimeWindow.opener = null;
    runtimeWindow.location.replace(runtimeUrl);
    client.uploadToken = null;
    $("#start-session").disabled = true;
    setStatus("SiLike está preparando su sistema. Tu IPA se instalará automáticamente cuando termine.", "info");
  }

  async function startSession() {
    if (!selectedFile || sessionStarting || sessionActive) return;
    sessionStarting = true;
    $("#start-session").disabled = true;
    try {
      client = newClient();
      const format = fileTypeSelect.value;
      setStatus("Uploading and verifying file…");
      uploadInfo = await client.upload(selectedFile, format);
      renderMetadata(uploadInfo.metadata);
      if (format === "ipa") {
        packageCard.hidden = false;
        const encryption = String(uploadInfo.metadata?.Encryption || "Unknown");
        if (encryption === "Encrypted") {
          ipaRuntimeAvailable = false;
          $("#start-session").textContent = "Encrypted IPA cannot be installed";
          $("#start-session").disabled = true;
          setStatus(
            "IPA recibido y examinado, pero el ejecutable está cifrado. SiLike solo admite IPAs sin cifrar. Usa una compilación sin cifrar que tengas autorización para ejecutar; RunEverything no intentará descifrarla.",
            "error",
          );
          return;
        }
        const supportedEncryptionStates = new Set([
          "Not encrypted (cryptid=0)",
          "Not encrypted (all slices cryptid=0)",
        ]);
        if (!supportedEncryptionStates.has(encryption)) {
          ipaRuntimeAvailable = false;
          $("#start-session").textContent = "IPA encryption could not be verified";
          $("#start-session").disabled = true;
          setStatus(
            "No se pudo confirmar que todas las arquitecturas del ejecutable estén sin cifrar. SiLike solo admite IPAs sin cifrar. Usa una compilación cuyo estado pueda verificarse; RunEverything no intentará descifrarla.",
            "error",
          );
          return;
        }
        $("#start-session").textContent = "iOS runtime in development";
        $("#start-session").disabled = true;
        const runtime = await client.iosRuntimeHealth();
        const browser = await window.RunEverythingIOSBrowserReadiness();
        ipaRuntimeAvailable = Boolean(runtime.available && browser.available);
        $("#start-session").textContent = ipaRuntimeAvailable
          ? "Install in remote iOS runtime"
          : runtime.available ? "Browser requirements missing" : "iOS runtime assets missing";
        $("#start-session").disabled = !ipaRuntimeAvailable;
        const missing = [...(runtime.missing || []), ...browser.missing];
        const localIpaApi = !API_BASE && client.baseUrl === LOCAL_IPA_API_BASE;
        const localInstallCommand = "PowerShell: .\\scripts\\Install-SiLikeRuntime.ps1 -SkipApiRestart";
        const remoteInstallCommand = "python scripts/install-silike-runtime.py";
        const runtimeMessage = ipaRuntimeAvailable
          ? "IPA validado. SiLike está listo. En la primera ejecución descargará y preparará su sistema invitado en el navegador; después instalará el IPA. La compatibilidad de la app todavía debe comprobarse."
          : `IPA validado y guardado. Faltan recursos SiLike: ${missing.join(", ")}. ${localIpaApi ? localInstallCommand : remoteInstallCommand} desde la carpeta RunEverything en el equipo que ejecuta la API. Después, SiLike prepara su imagen de compatibilidad en el almacenamiento del navegador; no hace falta descargar un IPSW de Apple.`;
        setStatus(runtimeMessage, ipaRuntimeAvailable ? "success" : "info");
        return;
      }
      if (format === "apk") {
        packageCard.hidden = false;
        let runtime = { available: false, missing: ["Agente Android local no disponible."] };
        try { runtime = await client.androidRuntimeHealth(); }
        catch (error) { runtime.missing = [error.message]; }
        const isSplitApk = uploadInfo.metadata["Package Type"] === "Split APK";
        $("#start-session").textContent = isSplitApk
          ? "Split APK not supported yet"
          : runtime.available ? "Start in Android Emulator" : "Android host agent unavailable";
        $("#start-session").disabled = !runtime.available || isSplitApk;
        const guestNetworkEnabled = String(runtime.network || "").startsWith("internet-enabled");
        setStatus(
          isSplitApk
            ? "Este archivo es un split APK. RunEverything necesita el APK base y todos sus splits para instalarlo con adb install-multiple; sube un APK universal o un paquete convertido con bundletool."
            : runtime.available
              ? guestNetworkEnabled
                ? "APK validado. El agente permite Internet sin filtro de salida; ejecuta solo APK de confianza."
                : "APK validado. El agente está listo; la red del invitado permanecerá desactivada."
              : `APK validado y guardado. Para ejecutarlo inicia el agente Android en el PC. ${(runtime.missing || []).join(", ")}.\nComando: python scripts/android-host-agent.py`,
          isSplitApk ? "info" : runtime.available && !guestNetworkEnabled ? "success" : "info",
        );
        return;
      }
      if (format === "dmg") {
        packageCard.hidden = false;
        let runtime = { available: false, missing: ["Agente Darling local no disponible."] };
        try { runtime = await client.dmgRuntimeHealth(); }
        catch (error) { runtime.missing = [error.message]; }
        $("#start-session").textContent = runtime.available
          ? "Mount DMG read-only"
          : "Darling host agent unavailable";
        $("#start-session").disabled = !runtime.available;
        setStatus(
          runtime.available
            ? "DMG validado. Darling está disponible; se montará en solo lectura. Las aplicaciones requieren confirmación antes de abrirse y no quedan aisladas."
            : `DMG validado y guardado. Para continuar inicia el agente Darling en Fedora. ${(runtime.missing || []).join(", ")}.\nComando: python scripts/dmg-host-agent.py`,
          runtime.available ? "success" : "info",
        );
        return;
      }
      $("#start-session").textContent = "Start";
      if (!uploadInfo.execution?.available) {
        throw new Error(uploadInfo.execution?.reason || "El servidor no tiene un runner configurado.");
      }
      setStatus(format === "exe" ? "Creating isolated Windows compatibility environment…" : "Creating isolated Linux environment…");
      const session = await client.createSession(uploadInfo.id, format);
      sessionActive = true;
      packageCard.hidden = true;
      sessionPanel.hidden = false;
      $("#session-title").textContent = selectedFile.name;
      $("#session-state").textContent = format === "exe" ? "Entorno Wine aislado · escritorio iniciando" : "Entorno Linux instalado · escritorio iniciando";
      setStatus(format === "exe" ? "Isolated Windows environment started." : "Package installed in the isolated environment.", "success");
      await loadApplications();
      if (!appSelect.disabled && appSelect.value) {
        await client.launch(appSelect.value);
        setStatus(`Application ${appSelect.selectedOptions[0].textContent} started.`, "success");
        await refreshScreen();
      } else {
        setStatus("The package installed, but no graphical application was detected.", "error");
      }
      scheduleScreenRefresh();
    } catch (error) {
      if (client?.sessionId) {
        try { await client.stop(); } catch (_) { client.clear(); }
      } else if (client) {
        client.clear();
      }
      sessionActive = false;
      hideUploadProgress();
      sessionPanel.hidden = true;
      $("#start-session").disabled = false;
      setStatus(error.message || "Could not start the isolated environment.", "error");
      if (!executeDialog.open) executeDialog.showModal();
    } finally {
      sessionStarting = false;
    }
  }

  async function loadApplications() {
    const data = await client.applications();
    const applications = Array.isArray(data.applications) ? data.applications : [];
    appSelect.replaceChildren();
    if (!applications.length) {
      appSelect.add(new Option("No se encontraron aplicaciones", ""));
      appSelect.disabled = true;
      $("#launch-app").disabled = true;
      $("#refresh-apps").disabled = false;
      return;
    }
    for (const application of applications) {
      appSelect.add(new Option(application.name || application.id, application.id));
    }
    appSelect.disabled = false;
    $("#launch-app").disabled = false;
    $("#refresh-apps").disabled = false;
  }

  $("#refresh-apps").addEventListener("click", async () => {
    if (!sessionActive) return;
    $("#refresh-apps").disabled = true;
    try {
      await loadApplications();
      setStatus("Lista de aplicaciones actualizada.", "success");
    } catch (error) {
      handleSessionError(error);
    } finally {
      $("#refresh-apps").disabled = !sessionActive;
    }
  });

  $("#launch-app").addEventListener("click", async () => {
    if (!sessionActive || !appSelect.value) return;
    $("#launch-app").disabled = true;
    try {
      if (client.sessionBackend === "dmg") {
        const approved = window.confirm(
          "Darling no es un sandbox ni una máquina virtual. La aplicación del DMG se ejecutará con los permisos de tu usuario en Fedora. Ejecuta solo software de confianza. ¿Abrirla?"
        );
        if (!approved) return;
        await client.launch(appSelect.value, { approved: true });
      } else {
        await client.launch(appSelect.value);
      }
      $("#session-state").textContent = `Abriendo ${appSelect.selectedOptions[0].textContent}…`;
      await refreshScreen();
      scheduleScreenRefresh();
    } catch (error) {
      handleSessionError(error);
    } finally {
      $("#launch-app").disabled = !sessionActive || appSelect.disabled;
    }
  });

  $("#refresh-screen").addEventListener("click", refreshScreen);

  async function refreshScreen() {
    if (!sessionActive || screenBusy) return;
    screenBusy = true;
    $("#refresh-screen").disabled = true;
    try {
      const blob = await client.screen();
      const nextUrl = URL.createObjectURL(blob);
      const previous = screenUrl;
      screenUrl = nextUrl;
      desktopImage.src = nextUrl;
      desktopImage.hidden = false;
      desktopPlaceholder.hidden = true;
      if (previous) URL.revokeObjectURL(previous);
      $("#session-state").textContent = `Escritorio activo · ${desktopImage.naturalWidth} × ${desktopImage.naturalHeight}`;
    } catch (error) {
      handleSessionError(error);
    } finally {
      screenBusy = false;
      $("#refresh-screen").disabled = !sessionActive;
    }
  }

  function scheduleScreenRefresh() {
    clearTimeout(screenTimer);
    if (!sessionActive) return;
    screenTimer = setTimeout(async () => {
      await refreshScreen();
      scheduleScreenRefresh();
    }, 700);
  }

  function handleSessionError(error) {
    setStatus(error.message || "Error de comunicación con la sesión.", "error");
    if (error.status === 401 || error.status === 404 || error.status === 409) {
      clearTimeout(screenTimer);
      sessionActive = false;
      client?.clear();
      $("#session-state").textContent = "Sesión expirada o cerrada.";
      sessionPanel.hidden = true;
      welcome.hidden = false;
      packageCard.hidden = true;
      $("#start-session").disabled = !selectedFile;
      $("#stop-session").disabled = false;
      $("#launch-app").disabled = true;
      $("#refresh-apps").disabled = true;
      $("#refresh-screen").disabled = true;
      appSelect.replaceChildren(new Option("Sesión expirada", ""));
      desktopImage.hidden = true;
      desktopPlaceholder.hidden = false;
      if (screenUrl) URL.revokeObjectURL(screenUrl);
      screenUrl = null;
    }
  }

  $("#stop-session").addEventListener("click", async () => {
    if (!sessionActive || !client) return;
    $("#stop-session").disabled = true;
    clearTimeout(screenTimer);
    try {
      await client.stop();
      setStatus("Sesión detenida y acceso revocado.", "success");
    } catch (error) {
      setStatus(`No se pudo confirmar el cierre: ${error.message}`, "error");
      client.clear();
    } finally {
      sessionActive = false;
      sessionPanel.hidden = true;
      welcome.hidden = false;
      packageCard.hidden = false;
      $("#start-session").disabled = !selectedFile;
      $("#stop-session").disabled = false;
      $("#launch-app").disabled = true;
      $("#refresh-apps").disabled = true;
      $("#refresh-screen").disabled = true;
      appSelect.replaceChildren(new Option("Sin sesión", ""));
      desktopImage.hidden = true;
      desktopPlaceholder.hidden = false;
      if (screenUrl) URL.revokeObjectURL(screenUrl);
      screenUrl = null;
    }
  });

  let lastPointerMove = 0;
  let pointerInputQueue = Promise.resolve();
  function sendPointerInput(kind, payload) {
    pointerInputQueue = pointerInputQueue.then(() => client.input(kind, payload)).catch(handleSessionError);
    return pointerInputQueue;
  }
  const pointerCoordinates = (event) => {
    const rect = desktopImage.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: Math.max(0, Math.min((desktopImage.naturalWidth || 1280) - 1, Math.round((event.clientX - rect.left) * (desktopImage.naturalWidth || 1280) / rect.width))),
      y: Math.max(0, Math.min((desktopImage.naturalHeight || 800) - 1, Math.round((event.clientY - rect.top) * (desktopImage.naturalHeight || 800) / rect.height))),
    };
  };
  const pointerButton = (button) => button === 2 ? "right" : button === 1 ? "middle" : "left";

  desktopFrame.addEventListener("pointerdown", async (event) => {
    if (!sessionActive || !screenUrl || event.button > 2) return;
    desktopFrame.focus();
    desktopFrame.setPointerCapture?.(event.pointerId);
    const point = pointerCoordinates(event);
    if (!point) return;
    try { await sendPointerInput("button", { ...point, button: pointerButton(event.button), action: "down" }); }
    catch (error) { handleSessionError(error); }
  });
  desktopFrame.addEventListener("pointerup", async (event) => {
    if (!sessionActive || !screenUrl || event.button > 2) return;
    const point = pointerCoordinates(event);
    if (!point) return;
    try { await sendPointerInput("button", { ...point, button: pointerButton(event.button), action: "up" }); }
    catch (error) { handleSessionError(error); }
  });
  desktopFrame.addEventListener("pointermove", (event) => {
    if (!sessionActive || !screenUrl) return;
    const now = performance.now();
    if (now - lastPointerMove < 70) return;
    lastPointerMove = now;
    const point = pointerCoordinates(event);
    if (point) void sendPointerInput("move", point);
  });
  desktopFrame.addEventListener("contextmenu", (event) => event.preventDefault());

  const keyMap = {
    Enter: "Return", Escape: "Escape", Tab: "Tab", " ": "space",
    Backspace: "BackSpace", Delete: "Delete",
    ArrowLeft: "Left", ArrowRight: "Right", ArrowUp: "Up", ArrowDown: "Down",
    Home: "Home", End: "End", PageUp: "Page_Up", PageDown: "Page_Down",
    F5: "F5", F11: "F11",
  };
  document.addEventListener("keydown", async (event) => {
    if (!sessionActive || !desktopFrame.matches(":focus-within")) return;
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement) return;
    let key = keyMap[event.key];
    if (event.ctrlKey && ["a", "c", "v", "x", "l", "w", "q"].includes(event.key.toLowerCase())) {
      key = `ctrl+${event.key.toLowerCase()}`;
    } else if (event.altKey && event.key === "F4") {
      key = "alt+F4";
    }
    if (key) {
      event.preventDefault();
      try { await client.input("key", { key }); } catch (error) { handleSessionError(error); }
      return;
    }
    if (!event.ctrlKey && !event.altKey && !event.metaKey && event.key.length === 1 && event.key >= " ") {
      event.preventDefault();
      try { await client.input("text", { text: event.key }); } catch (error) { handleSessionError(error); }
    }
  });

  checkRemoteRuntime();
  window.addEventListener("pagehide", () => {
    clearTimeout(screenTimer);
    if (screenUrl) URL.revokeObjectURL(screenUrl);
  });
})();
