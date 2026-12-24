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
      this.XMLHttpRequest = options.XMLHttpRequest ?? root.XMLHttpRequest;
      this.uploadToken = null;
      this.sessionId = null;
      this.sessionToken = null;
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

    async upload(file, onProgress = () => {}) {
      if (!(file instanceof Blob)) {
        throw new RunEverythingApiError("Selecciona un archivo válido.");
      }
      const form = new FormData();
      form.append("file", file, file.name || "package.deb");
      const format = String(file.name || "").toLowerCase().endsWith(".exe") ? "exe" : "deb";
      const path = `/api/files/${format}`;

      // Use XHR in browsers so the UI can report real bytes sent; retain fetch for test/runtime hosts
      // that do not provide XMLHttpRequest.
      let data;
      if (this.XMLHttpRequest) {
        data = await new Promise((resolve, reject) => {
          const xhr = new this.XMLHttpRequest();
          xhr.open("POST", `${this.baseUrl}${path}`);
          xhr.responseType = "json";
          xhr.upload.onprogress = (event) => {
            if (event.lengthComputable) onProgress(Math.min(100, Math.round(event.loaded / event.total * 100)));
          };
          xhr.onload = () => {
            let payload = xhr.response;
            if (!payload && xhr.responseText) {
              try { payload = JSON.parse(xhr.responseText); } catch (_) { payload = {}; }
            }
            if (xhr.status < 200 || xhr.status >= 300) {
              reject(new RunEverythingApiError(payload?.detail || "No se pudo subir el archivo.", xhr.status));
              return;
            }
            resolve(payload || {});
          };
          xhr.onerror = () => reject(new RunEverythingApiError("Error de red durante la subida."));
          xhr.onabort = () => reject(new RunEverythingApiError("La subida fue cancelada."));
          xhr.send(form);
        });
      } else {
        const response = await this.request(path, { method: "POST", body: form });
        data = await response.json();
        onProgress(100);
      }
      if (!data.id || !data.upload_token) {
        throw new RunEverythingApiError("El servidor no devolvió una autorización de subida válida.");
      }
      this.uploadToken = data.upload_token;
      return data;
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
      return data;
    }

    async state() {
      this.requireSession();
      const response = await this.request(`/api/sessions/${this.sessionId}`, {}, true);
      return response.json();
    }

    async applications() {
      this.requireSession();
      const response = await this.request(`/api/sessions/${this.sessionId}/applications`, {}, true);
      return response.json();
    }

    async launch(applicationId) {
      this.requireSession();
      const response = await this.request(`/api/sessions/${this.sessionId}/launch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ application_id: applicationId }),
      }, true);
      return response.json();
    }

    async screen() {
      this.requireSession();
      const response = await this.request(`/api/sessions/${this.sessionId}/screen`, {}, true);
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
      const response = await this.request(`/api/sessions/${this.sessionId}/input/${kind}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }, true);
      return response.json();
    }

    async stop() {
      this.requireSession();
      const response = await this.request(`/api/sessions/${this.sessionId}`, {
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
    }
  }

  root.RunEverythingSessionClient = RunEverythingSessionClient;
  root.RunEverythingApiError = RunEverythingApiError;
})(window);
