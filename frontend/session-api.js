/* Browser client for RunEverything's capability-token session API.
   Tokens stay in this object in memory; they are never written to web storage. */
(function (root) {
  "use strict";

  class RunEverythingApiError extends Error {
    constructor(message, status = 0) {
      super(message);
      this.name = "RunEverythingApiError";
      this.status = status;
    }
  }

  class RunEverythingSessionClient {
    constructor(options = {}) {
      const configured = options.baseUrl ?? root.RUNEVERYTHING_API_URL ?? "";
      this.baseUrl = String(configured).replace(/\/+$/, "");
      if (!this.baseUrl) {
        throw new RunEverythingApiError("Configura RUNEVERYTHING_API_URL para conectar el servidor.");
      }
      this.fetch = options.fetch ?? root.fetch.bind(root);
      this.androidAgentUrl = String(options.androidAgentUrl ?? root.RUNEVERYTHING_ANDROID_AGENT_URL ?? "").replace(/\/+$/, "");
      this.dmgAgentUrl = String(options.dmgAgentUrl ?? root.RUNEVERYTHING_DMG_AGENT_URL ?? "").replace(/\/+$/, "");
      this.uploadToken = null;
      this.sessionId = null;
      this.sessionToken = null;
      this.sessionBackend = "api";
    }

    async request(path, options = {}, authorized = false) {
      const headers = new Headers(options.headers || {});
      if (authorized) {
        if (!this.sessionToken) {
          throw new RunEverythingApiError("La sesión no está autenticada.", 401);
        }
        headers.set("Authorization", `Bearer ${this.sessionToken}`);
      }
      const response = await this.fetch(`${this.baseUrl}${path}`, {
        ...options,
        headers,
        cache: "no-store",
      });
      if (!response.ok) {
        let message = "No se pudo completar la solicitud.";
        try {
          const payload = await response.json();
          message = payload.detail || message;
        } catch (_) {
          // Keep the generic message when the server does not return JSON.
        }
        throw new RunEverythingApiError(message, response.status);
      }
      return response;
    }

    async upload(file, format = null) {
      if (!(file instanceof Blob)) {
        throw new RunEverythingApiError("Selecciona un archivo válido.");
      }
      const form = new FormData();
      form.append("file", file, file.name || "package.deb");
      const inferred = String(file.name || "").split(".").pop().toLowerCase();
      const selectedFormat = format || (["deb", "exe", "ipa", "apk", "dmg"].includes(inferred) ? inferred : "deb");
      if (!["deb", "exe", "ipa", "apk", "dmg"].includes(selectedFormat)) {
        throw new RunEverythingApiError("Formato de archivo no admitido.");
      }
      const response = await this.request(`/api/files/${selectedFormat}`, { method: "POST", body: form });
      const data = await response.json();
      if (!data.id || !data.upload_token) {
        throw new RunEverythingApiError("El servidor no devolvió una autorización de subida válida.");
      }
      this.uploadToken = data.upload_token;
      return data;
    }

    async iosRuntimeHealth() {
      const response = await this.request("/api/ios/runtime/health");
      const health = await response.json();
      if (!health.available) return health;

      // Execute may be hosted on GitHub Pages, where the opener document is
      // not cross-origin isolated. The separate SiLike page on the API origin
      // must carry the isolation headers; verify that document directly.
      const runtimePage = await this.request("/ios-runtime/");
      const requiredIsolationHeaders = [
        ["Cross-Origin-Opener-Policy", "same-origin"],
        ["Cross-Origin-Embedder-Policy", "require-corp"],
        ["Cross-Origin-Resource-Policy", "same-origin"],
      ];
      const missingIsolationHeaders = requiredIsolationHeaders
        .filter(([name, expected]) => runtimePage.headers.get(name) !== expected)
        .map(([name, expected]) => name + ": " + expected);
      if (missingIsolationHeaders.length) {
        return {
          ...health,
          available: false,
          status: "runtime-isolation-headers-missing",
          missing: [...(health.missing || []), ...missingIsolationHeaders],
        };
      }

      // Verify the actual pinned WASM payload in this browser, not only its
      // four-byte magic header on the API host.
      const manifestResponse = await this.request("/ios-runtime/prepared.json");
      const manifest = await manifestResponse.json();
      const runtimeId = manifest?.runtime?.id;
      const runtimeBase = manifest?.runtime?.base;
      if (typeof runtimeId !== "string" || !/^[a-f0-9]{64}$/.test(runtimeId)
          || runtimeBase !== "./runtime/" + runtimeId + "/") {
        return { ...health, available: false, status: "invalid-runtime-manifest",
          missing: [...(health.missing || []), "valid browser runtime manifest"] };
      }

      const moduleNames = ["silike-runtime.wasm", "silike-shaders.wasm", "neo_wgsl.wasm"];
      const modules = await Promise.all(moduleNames.map(async name => {
        const path = "/ios-runtime/runtime/" + runtimeId + "/" + name;
        try {
          const asset = await this.request(path);
          const bytes = await asset.arrayBuffer();
          const compiled = await WebAssembly.compile(bytes);
          return { name, ok: true, bytes: bytes.byteLength,
            imports: WebAssembly.Module.imports(compiled).length,
            exports: WebAssembly.Module.exports(compiled).length };
        } catch (error) {
          return { name, ok: false, error: error.message || String(error) };
        }
      }));
      const failed = modules.filter(module => !module.ok).map(module => module.name);
      return { ...health, available: failed.length === 0,
        status: failed.length ? "wasm-compilation-failed" : "wasm-compiled",
        missing: [...(health.missing || []), ...failed.map(name => name + " (browser WASM compilation failed)")],
        checks: { ...(health.checks || {}), browser_wasm_compilation: modules } };
    }

    async androidRuntimeHealth() {
      if (!this.androidAgentUrl) throw new RunEverythingApiError("El runtime Android remoto no está configurado en el servidor.");
      let response;
      try {
        response = await this.fetch(`${this.androidAgentUrl}/health`, { cache: "no-store" });
      } catch (_) {
        throw new RunEverythingApiError("No se pudo conectar con el agente Android local. Inicia scripts/android-host-agent.py en tu PC.");
      }
      if (!response.ok) {
        throw new RunEverythingApiError("El agente Android local no está disponible.", response.status);
      }
      return response.json();
    }

    async dmgRuntimeHealth() {
      if (!this.dmgAgentUrl) throw new RunEverythingApiError("El runtime macOS remoto no está configurado en el servidor.");
      let response;
      try {
        response = await this.fetch(`${this.dmgAgentUrl}/health`, { cache: "no-store" });
      } catch (_) {
        throw new RunEverythingApiError("No se pudo conectar con el agente Darling local. Inicia scripts/dmg-host-agent.py en Fedora.");
      }
      if (!response.ok) {
        throw new RunEverythingApiError("El agente Darling local no está disponible.", response.status);
      }
      return response.json();
    }

    async createDmgSession(fileId) {
      if (!this.dmgAgentUrl) throw new RunEverythingApiError("El runtime macOS remoto no está configurado en el servidor.");
      if (!this.uploadToken) {
        throw new RunEverythingApiError("La autorización del DMG ya no está disponible. Súbelo de nuevo.", 401);
      }
      const response = await this.fetch(`${this.dmgAgentUrl}/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file_id: fileId, upload_token: this.uploadToken }),
        cache: "no-store",
      });
      if (!response.ok) {
        let message = "El agente Darling no pudo montar el DMG.";
        try { message = (await response.json()).detail || message; } catch (_) {}
        throw new RunEverythingApiError(message, response.status);
      }
      const data = await response.json();
      if (!data.id || !data.session_token) {
        throw new RunEverythingApiError("El agente Darling no devolvió una sesión válida.");
      }
      this.uploadToken = null;
      this.sessionId = data.id;
      this.sessionToken = data.session_token;
      this.sessionBackend = "dmg";
      return data;
    }

    async createAndroidSession(fileId, packageName) {
      if (!this.androidAgentUrl) throw new RunEverythingApiError("El runtime Android remoto no está configurado en el servidor.");
      if (!this.uploadToken) {
        throw new RunEverythingApiError("La autorización del APK ya no está disponible. Súbelo de nuevo.", 401);
      }
      const response = await this.fetch(`${this.androidAgentUrl}/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          file_id: fileId,
          upload_token: this.uploadToken,
          package_name: packageName,
        }),
        cache: "no-store",
      });
      if (!response.ok) {
        let message = "El agente Android no pudo crear la sesión.";
        try { message = (await response.json()).detail || message; } catch (_) {}
        throw new RunEverythingApiError(message, response.status);
      }
      const data = await response.json();
      if (!data.id || !data.session_token) {
        throw new RunEverythingApiError("El agente Android no devolvió una sesión válida.");
      }
      this.uploadToken = null;
      this.sessionId = data.id;
      this.sessionToken = data.session_token;
      this.sessionBackend = "android";
      return data;
    }

    async sessionRequest(path, options = {}, authorized = true) {
      if (!["android", "dmg"].includes(this.sessionBackend)) {
        return this.request(`/api${path}`, options, authorized);
      }
      const agentUrl = this.sessionBackend === "dmg" ? this.dmgAgentUrl : this.androidAgentUrl;
      if (!agentUrl) throw new RunEverythingApiError("El runtime remoto de esta sesión no está configurado.");
      const headers = new Headers(options.headers || {});
      if (authorized) {
        if (!this.sessionToken) {
          throw new RunEverythingApiError("La sesión Android no está autenticada.", 401);
        }
        headers.set("Authorization", `Bearer ${this.sessionToken}`);
      }
      let response;
      try {
        response = await this.fetch(`${agentUrl}${path}`, {
          ...options,
          headers,
          cache: "no-store",
        });
      } catch (_) {
        throw new RunEverythingApiError("Se perdió la conexión con el agente Android local.");
      }
      if (!response.ok) {
        let message = "El agente Android rechazó la solicitud.";
        try { message = (await response.json()).detail || message; } catch (_) {}
        throw new RunEverythingApiError(message, response.status);
      }
      return response;
    }

    async createSession(fileId, format = "deb") {
      if (!this.uploadToken) {
        throw new RunEverythingApiError("Primero debes subir un paquete.");
      }
      const response = await this.request("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(format === "deb"
          ? { file_id: fileId, upload_token: this.uploadToken }
          : { file_id: fileId, upload_token: this.uploadToken, format }),
      });
      const data = await response.json();
      if (!data.id || !data.session_token) {
        throw new RunEverythingApiError("El servidor no devolvió un token de sesión válido.");
      }
      this.uploadToken = null;
      this.sessionId = data.id;
      this.sessionToken = data.session_token;
      this.sessionBackend = "api";
      return data;
    }

    async state() {
      this.requireSession();
      const response = await this.sessionRequest(`/sessions/${this.sessionId}`, {}, true);
      return response.json();
    }

    async applications() {
      this.requireSession();
      const response = await this.sessionRequest(`/sessions/${this.sessionId}/applications`, {}, true);
      return response.json();
    }

    async launch(applicationId, options = {}) {
      this.requireSession();
      const body = { application_id: applicationId };
      if (this.sessionBackend === "dmg") body.approved = options.approved === true;
      const response = await this.sessionRequest(`/sessions/${this.sessionId}/launch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }, true);
      return response.json();
    }

    async screen() {
      this.requireSession();
      const response = await this.sessionRequest(`/sessions/${this.sessionId}/screen`, {}, true);
      const type = response.headers.get("content-type") || "";
      if (!type.includes("image/png")) {
        throw new RunEverythingApiError("El servidor no devolvió una imagen PNG.");
      }
      return response.blob();
    }

    async input(kind, payload) {
      this.requireSession();
      if (!["click", "move", "button", "text", "key"].includes(kind)) {
        throw new RunEverythingApiError("Tipo de entrada no permitido.");
      }
      const response = await this.sessionRequest(`/sessions/${this.sessionId}/input/${kind}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }, true);
      return response.json();
    }

    async stop() {
      this.requireSession();
      const response = await this.sessionRequest(`/sessions/${this.sessionId}`, {
        method: "DELETE",
      }, true);
      const data = await response.json();
      this.clear();
      return data;
    }

    requireSession() {
      if (!this.sessionId || !this.sessionToken) {
        throw new RunEverythingApiError("No hay una sesión activa.", 401);
      }
    }

    clear() {
      this.uploadToken = null;
      this.sessionToken = null;
      this.sessionId = null;
      this.sessionBackend = "api";
    }
  }

  async function iosBrowserReadiness(environment = root) {
    const missing = [];
    const navigator = environment.navigator || {};
    // The opener may be hosted on GitHub Pages and does not need isolation.
    // COOP/COEP/ CORP are checked on the actual API-hosted SiLike document above.
    if (typeof environment.Worker !== "function") missing.push("Web Workers");
    if (typeof environment.WebAssembly?.instantiate !== "function") missing.push("WebAssembly");
    if (typeof environment.DecompressionStream !== "function") missing.push("gzip decompression streams");
    if (typeof navigator.storage?.getDirectory !== "function") missing.push("Origin Private File System (OPFS)");

    // SiLike renders the guest through WebGPU. Merely exposing navigator.gpu
    // is insufficient: requestAdapter() can still return null on unsupported
    // browsers, disabled GPU configurations, or unavailable devices.
    if (typeof navigator.gpu?.requestAdapter !== "function") {
      missing.push("WebGPU");
    } else {
      try {
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
        if (!adapter) {
          missing.push("WebGPU adapter");
        } else {
          try {
            const device = await adapter.requestDevice();
            device.destroy();
          } catch (_) {
            missing.push("WebGPU device");
          }
        }
      } catch (_) {
        missing.push("WebGPU adapter");
      }
    }
    return { available: missing.length === 0, missing };
  }

  root.RunEverythingSessionClient = RunEverythingSessionClient;
  root.RunEverythingApiError = RunEverythingApiError;
  root.RunEverythingIOSBrowserReadiness = iosBrowserReadiness;
})(window);
