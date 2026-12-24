(() => {
  "use strict";

  const $ = (selector) => document.querySelector(selector);
  const fileInput = $("#file");
  const dropzone = $("#dropzone");
  const status = $("#status");
  const apiUrl = $("#api-url");
  const packageCard = $("#package-card");
  const sessionPanel = $("#session");
  const desktopFrame = $("#desktop-frame");
  const desktopImage = $("#desktop-screen");
  const desktopPlaceholder = $("#desktop-placeholder");
  const appSelect = $("#applications");

  const savedUrl = localStorage.getItem("runeverything.apiUrl") || window.RUNEVERYTHING_API_URL || "";
  apiUrl.value = savedUrl;

  let selectedFile = null;
  let client = null;
  let uploadInfo = null;
  let screenTimer = null;
  let screenUrl = null;
  let screenBusy = false;
  let sessionActive = false;
  let sessionStarting = false;

  function setStatus(message, kind = "") {
    status.textContent = message;
    status.dataset.kind = kind;
  }

  function apiBase() {
    const value = apiUrl.value.trim().replace(/\/+$/, "");
    if (!value) throw new Error("Introduce la dirección de tu servidor API.");
    const parsed = new URL(value);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
    if (parsed.protocol !== "https:" && !(local && parsed.protocol === "http:")) {
      throw new Error("Por seguridad, el servidor debe usar HTTPS (HTTP solo se permite en localhost).");
    }
    return value;
  }

  function newClient() {
    return new RunEverythingSessionClient({ baseUrl: apiBase() });
  }

  $("#save-server").addEventListener("click", async () => {
    try {
      const base = apiBase();
      localStorage.setItem("runeverything.apiUrl", base);
      window.RUNEVERYTHING_API_URL = base;
      setStatus("Comprobando el servidor…");
      const response = await fetch(`${base}/api/health`, { cache: "no-store" });
      if (!response.ok) throw new Error(`El servidor respondió HTTP ${response.status}.`);
      const health = await response.json();
      if (health.execution !== "session-gateway" || health.status !== "ok") {
        setStatus("API conectada, pero el runner no está disponible todavía.", "error");
        return;
      }
      setStatus("Servidor y runner disponibles. Ya puedes iniciar una sesión.", "success");
    } catch (error) {
      setStatus(`Dirección guardada, pero no se pudo verificar el servidor: ${error.message}`, "error");
    }
  });

  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (file) selectFile(file);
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
    if (file) selectFile(file);
  });

  function selectFile(file) {
    if (!/\.(deb|exe)$/i.test(file.name)) {
      setStatus("Selecciona un archivo .deb o .exe.", "error");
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
    packageCard.hidden = false;
    $("#package-name").textContent = file.name;
    $("#package-size").textContent = formatBytes(file.size);
    $("#metadata").replaceChildren();
    $("#start-session").disabled = false;
    setStatus("Archivo seleccionado. Inicia el entorno aislado para ejecutarlo.");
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

  $("#start-session").addEventListener("click", startSession);

  async function startSession() {
    if (!selectedFile || sessionStarting || sessionActive) return;
    sessionStarting = true;
    $("#start-session").disabled = true;
    try {
      client = newClient();
      const format = selectedFile.name.toLowerCase().endsWith(".exe") ? "exe" : "deb";
      setStatus("Subiendo y verificando el archivo…");
      uploadInfo = await client.upload(selectedFile);
      renderMetadata(uploadInfo.metadata);
      if (!uploadInfo.execution?.available) {
        throw new Error(uploadInfo.execution?.reason || "El servidor no tiene un runner configurado.");
      }
      setStatus(format === "exe" ? "Archivo recibido. Creando contenedor Wine aislado…" : "Paquete recibido. Creando contenedor Linux aislado…");
      const session = await client.createSession(uploadInfo.id, format);
      sessionActive = true;
      packageCard.hidden = true;
      sessionPanel.hidden = false;
      $("#session-title").textContent = selectedFile.name;
      $("#session-state").textContent = format === "exe" ? "Entorno Wine aislado · escritorio iniciando" : "Entorno Linux instalado · escritorio iniciando";
      setStatus(format === "exe" ? "Sesión Wine iniciada. La compatibilidad depende de la aplicación." : "Sesión iniciada.", "success");
      await loadApplications();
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
      $("#start-session").disabled = false;
      setStatus(error.message || "No se pudo iniciar el entorno.", "error");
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
      await client.launch(appSelect.value);
      $("#session-state").textContent = `Abriendo ${appSelect.selectedOptions[0].textContent}…`;
      await refreshScreen();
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
      $("#session-state").textContent = "Escritorio activo · 1280 × 800";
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
    }, 1200);
  }

  function handleSessionError(error) {
    setStatus(error.message || "Error de comunicación con la sesión.", "error");
    if (error.status === 401 || error.status === 404 || error.status === 409) {
      clearTimeout(screenTimer);
      sessionActive = false;
      client?.clear();
      $("#session-state").textContent = "Sesión expirada o cerrada.";
      sessionPanel.hidden = true;
      packageCard.hidden = false;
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

  desktopFrame.addEventListener("click", async (event) => {
    if (!sessionActive || !screenUrl) return;
    desktopFrame.focus();
    const rect = desktopImage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = Math.max(0, Math.min(1279, Math.round((event.clientX - rect.left) * 1280 / rect.width)));
    const y = Math.max(0, Math.min(799, Math.round((event.clientY - rect.top) * 800 / rect.height)));
    try {
      await client.input("click", { x, y, button: event.button === 2 ? "right" : "left" });
    } catch (error) {
      handleSessionError(error);
    }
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

  window.addEventListener("pagehide", () => {
    clearTimeout(screenTimer);
    if (screenUrl) URL.revokeObjectURL(screenUrl);
  });
})();
