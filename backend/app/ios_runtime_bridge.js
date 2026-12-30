(() => {
  "use strict";

  const searchParams = new URLSearchParams(location.search || "");
  const candidateSessionId = searchParams.get("session") || "";
  const sessionId = /^[a-f0-9]{32}$/.test(candidateSessionId) ? candidateSessionId : "";
  const fragment = location.hash.startsWith("#") ? location.hash.slice(1) : "";
  const params = new URLSearchParams(fragment);
  const fileId = params.get("ipa") || "";
  const uploadToken = params.get("token") || "";
  const requestedName = params.get("name") || "application.ipa";
  const MAX_IPA_BYTES = 512 * 1024 * 1024;
  const SESSION_IDLE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

  const setStatus = (message) => {
    const node = document.querySelector("#status");
    if (node) node.textContent = message;
  };

  // Record activity so old, abandoned guest namespaces can be pruned on a later visit.
  // The active session is never eligible for expiry; background tabs refresh this heartbeat.
  const sessionLastUsedKey = sessionId ? `runeverything.silike.${sessionId}.lastUsed` : "";
  const markSessionActive = () => {
    if (!sessionLastUsedKey) return;
    try { localStorage.setItem(sessionLastUsedKey, String(Date.now())); } catch {}
  };
  const pruneExpiredSessions = async () => {
    if (!sessionId || !navigator.storage?.getDirectory) return;
    const root = await navigator.storage.getDirectory();
    for await (const [name] of root.entries()) {
      const match = /^runeverything-silike-([a-f0-9]{32})$/.exec(name);
      if (!match || match[1] === sessionId) continue;
      const oldSessionId = match[1];
      const lastUsed = Number(localStorage.getItem(`runeverything.silike.${oldSessionId}.lastUsed`) || 0);
      if (!Number.isFinite(lastUsed) || lastUsed <= 0 || Date.now() - lastUsed < SESSION_IDLE_TTL_MS) continue;
      try {
        await root.removeEntry(name, {recursive: true});
      } catch (error) {
        if (error.name !== "NotFoundError") continue;
      }
      for (const key of [
        `runeverything.silike.${oldSessionId}.stateRev`,
        `runeverything.silike.${oldSessionId}.lastUsed`,
        `silike-home-order-${oldSessionId}`,
        `silike.samples.${oldSessionId}`,
      ]) {
        try { localStorage.removeItem(key); } catch {}
      }
    }
  };

  // A session only owns its guest apps and mutable state. Keep SiLike's shared
  // compatibility image, runtime CacheStorage entries and shader cache intact.
  const waitForSessionIdle = () => new Promise((resolve, reject) => {
    const deadline = Date.now() + 3 * 60 * 1000;
    const check = () => {
      const launcher = document.querySelector("#launcher");
      const input = document.querySelector("#ipa");
      const leave = document.querySelector("#leave");
      const retry = document.querySelector("#prepare-retry");
      if (leave && !leave.hidden) {
        if (!leave.disabled) leave.click();
      } else if (retry && !retry.hidden) {
        resolve();
        return;
      } else if (launcher && !launcher.hidden && input instanceof HTMLInputElement && !input.disabled) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error("SiLike is still preparing or processing an app. Wait for it to finish, then clear the session."));
        return;
      }
      setTimeout(check, 150);
    };
    check();
  });

  const mountSessionControl = () => {
    if (!sessionId) return;
    markSessionActive();
    setInterval(markSessionActive, 60 * 1000);
    if (document.addEventListener) {
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) markSessionActive();
      });
    }
    void pruneExpiredSessions().catch(error => {
      setStatus(`RunEverything: expired IPA sessions could not be cleaned: ${error.message || "storage error"}`);
    });
    const device = document.querySelector("#device");
    if (!device || !document.createElement) return;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "×";
    button.title = "Clear this IPA session";
    button.setAttribute("aria-label", "Clear this IPA session");
    Object.assign(button.style, {
      position: "absolute",
      top: "12px",
      right: "14px",
      zIndex: "100",
      width: "30px",
      height: "30px",
      display: "grid",
      placeItems: "center",
      padding: "0",
      border: "1px solid rgba(255,255,255,.22)",
      borderRadius: "50%",
      color: "rgba(255,255,255,.96)",
      background: "rgba(24,24,28,.78)",
      backdropFilter: "blur(12px)",
      WebkitBackdropFilter: "blur(12px)",
      font: "500 20px/1 system-ui, sans-serif",
      cursor: "pointer",
    });
    button.addEventListener("click", async () => {
      if (button.disabled) return;
      const accepted = window.confirm(
        "Clear this IPA session? Installed apps, bundles and saved app data in this browser will be removed. The shared SiLike system image and runtime downloads will stay available."
      );
      if (!accepted) return;
      button.disabled = true;
      try {
        await waitForSessionIdle();
        const root = await navigator.storage.getDirectory();
        const directoryName = "runeverything-silike-" + sessionId;
        try {
          await root.removeEntry(directoryName, {recursive: true});
        } catch (error) {
          if (error.name !== "NotFoundError") throw error;
        }
        for (const key of [
          `runeverything.silike.${sessionId}.stateRev`,
          `runeverything.silike.${sessionId}.lastUsed`,
          `silike-home-order-${sessionId}`,
          `silike.samples.${sessionId}`,
        ]) {
          try { localStorage.removeItem(key); } catch {}
        }
        window.location.reload();
      } catch (error) {
        button.disabled = false;
        setStatus(`RunEverything: ${error.message || "Could not clear this IPA session."}`);
      }
    });
    device.append(button);
  };

  if (sessionId) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", mountSessionControl, {once: true});
    } else {
      mountSessionControl();
    }
  }

  // Remove the one-time capability from the visible URL and browser history immediately.
  if (fragment) history.replaceState(null, document.title, location.pathname + location.search);
  if (!fragment) return;

  // SiLike keeps its installer busy while the system image and guest runtime prepare.
  // Wait for Home to reveal itself and re-enable the IPA input before dispatching change.
  const waitForInstallerReady = () => new Promise((resolve, reject) => {
    const deadline = Date.now() + 20 * 60 * 1000;
    const check = () => {
      const input = document.querySelector("#ipa");
      const launcher = document.querySelector("#launcher");
      const retry = document.querySelector("#prepare-retry");
      if (retry && !retry.hidden) {
        reject(new Error("SiLike could not prepare its system. Retry the system download, then upload the IPA again."));
        return;
      }
      if (input instanceof HTMLInputElement && !input.disabled && launcher && !launcher.hidden) {
        resolve(input);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error("SiLike did not finish preparing its system within 20 minutes. Keep the runtime tab open and retry."));
        return;
      }
      setTimeout(check, 250);
    };
    check();
  });

  if (!/^[a-f0-9]{32}$/.test(fileId) || uploadToken.length < 32 || uploadToken.length > 128) {
    setStatus("RunEverything: IPA transfer link is invalid or expired.");
    return;
  }

  const start = async () => {
    try {
      if (self.crossOriginIsolated !== true || typeof self.SharedArrayBuffer !== "function") {
        throw new Error(
          "The browser did not enable COOP/COEP isolation or SharedArrayBuffer. Open the local runtime in a browser that supports cross-origin isolation."
        );
      }
      setStatus("RunEverything: waiting for SiLike to finish preparing its system…");
      const input = await waitForInstallerReady();
      setStatus("RunEverything: securely transferring the selected IPA…");
      const response = await fetch(`/api/files/${encodeURIComponent(fileId)}/ipa`, {
        method: "GET",
        headers: { Authorization: `Bearer ${uploadToken}` },
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!response.ok) {
        throw new Error(response.status === 401
          ? "The one-time IPA transfer token has expired. Upload the IPA again."
          : "The local API could not provide the selected IPA.");
      }

      const declaredLength = response.headers.get("content-length");
      const expectedBytes = declaredLength && /^\d+$/.test(declaredLength) ? Number(declaredLength) : null;
      if (expectedBytes !== null && expectedBytes > MAX_IPA_BYTES) {
        throw new Error("The IPA exceeds the 512 MB local transfer limit.");
      }

      let bytes;
      if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        const chunks = [];
        let received = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            received += value.byteLength;
            if (received > MAX_IPA_BYTES) {
              await reader.cancel();
              throw new Error("The IPA exceeds the 512 MB local transfer limit.");
            }
            chunks.push(value);
            const progress = expectedBytes
              ? ` (${Math.min(100, Math.floor(received * 100 / expectedBytes))}%)`
              : ` (${(received / (1024 * 1024)).toFixed(1)} MB)`;
            setStatus(`RunEverything: transferring IPA${progress}…`);
          }
        } finally {
          reader.releaseLock?.();
        }
        if (expectedBytes !== null && received !== expectedBytes) {
          throw new Error("The IPA transfer ended before all declared bytes arrived.");
        }
        bytes = new Blob(chunks, { type: "application/octet-stream" });
      } else {
        bytes = await response.blob();
        if (bytes.size > MAX_IPA_BYTES) {
          throw new Error("The IPA exceeds the 512 MB local transfer limit.");
        }
        if (expectedBytes !== null && bytes.size !== expectedBytes) {
          throw new Error("The IPA transfer size does not match the server response.");
        }
      }

      const safeName = requestedName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "application.ipa";
      const ipaFile = new File([bytes], safeName.toLowerCase().endsWith(".ipa") ? safeName : `${safeName}.ipa`, {
        type: "application/octet-stream",
      });
      const transfer = new DataTransfer();
      transfer.items.add(ipaFile);
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      setStatus("RunEverything: IPA transferred. SiLike is processing the installation.");
    } catch (error) {
      setStatus(`RunEverything: ${error.message || "IPA transfer failed."}`);
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    void start();
  }
})();
