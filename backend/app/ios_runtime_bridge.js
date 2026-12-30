(() => {
  "use strict";

  const fragment = location.hash.startsWith("#") ? location.hash.slice(1) : "";
  if (!fragment) return;

  const params = new URLSearchParams(fragment);
  const fileId = params.get("ipa") || "";
  const uploadToken = params.get("token") || "";
  const requestedName = params.get("name") || "application.ipa";
  const MAX_IPA_BYTES = 512 * 1024 * 1024;

  // Remove the one-time capability from the visible URL and browser history immediately.
  history.replaceState(null, document.title, location.pathname + location.search);

  const setStatus = (message) => {
    const node = document.querySelector("#status");
    if (node) node.textContent = message;
  };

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

  // SiLike may install its bundled sample apps in the background on first visit.
  // That queue shares the same busy lock as user IPA installs, so reserve its
  // localStorage guard until this one-time external install has finished.
  const sampleInstallKey = "silike.samples";
  const nativeStorageGetItem = Storage.prototype.getItem;
  let sampleInstallGuardActive = true;
  const guardedStorageGetItem = function (key) {
    if (this === localStorage && key === sampleInstallKey && sampleInstallGuardActive) return "1";
    return Reflect.apply(nativeStorageGetItem, this, [key]);
  };
  try {
    Storage.prototype.getItem = guardedStorageGetItem;
    if (Storage.prototype.getItem !== guardedStorageGetItem) {
      throw new Error("The browser would not allow a temporary storage read guard.");
    }
  } catch {
    sampleInstallGuardActive = false;
    setStatus("RunEverything: cannot safely pause SiLike's sample installer in this browser.");
    return;
  }

  const restoreSampleInstallGuard = () => {
    if (!sampleInstallGuardActive) return;
    sampleInstallGuardActive = false;
    if (Storage.prototype.getItem === guardedStorageGetItem) {
      Storage.prototype.getItem = nativeStorageGetItem;
    }
  };
  addEventListener("pagehide", restoreSampleInstallGuard, {once: true});

  const waitForInstallerCompletion = (input) => new Promise((resolve, reject) => {
    const deadline = Date.now() + 20 * 60 * 1000;
    let observedBusy = input.disabled;
    const check = () => {
      if (input.disabled) observedBusy = true;
      else if (observedBusy) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error("SiLike did not finish processing the IPA within 20 minutes. Check its status and retry if needed."));
        return;
      }
      setTimeout(check, 250);
    };
    check();
  });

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

      // SiLike may begin installing its bundled sample apps after Home first appears.
      // Re-check readiness after the network transfer, immediately before dispatching,
      // so the one-time handoff cannot race an in-progress guest install.
      const installInput = await waitForInstallerReady();
      const safeName = requestedName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "application.ipa";
      const ipaFile = new File([bytes], safeName.toLowerCase().endsWith(".ipa") ? safeName : `${safeName}.ipa`, {
        type: "application/octet-stream",
      });
      const transfer = new DataTransfer();
      transfer.items.add(ipaFile);
      installInput.files = transfer.files;
      setStatus("RunEverything: IPA transferred. SiLike is processing the installation.");
      installInput.dispatchEvent(new Event("change", { bubbles: true }));
      // SiLike's change handler clears the file and synchronously disables the input
      // when operation('install') accepts the IPA. If it remains enabled, the event
      // was ignored (for example, because another install was already busy).
      if (!installInput.disabled) {
        throw new Error("SiLike did not accept the IPA install event. Keep the runtime open and retry the upload.");
      }
      await waitForInstallerCompletion(installInput);
      restoreSampleInstallGuard();
    } catch (error) {
      restoreSampleInstallGuard();
      setStatus(`RunEverything: ${error.message || "IPA transfer failed."}`);
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    void start();
  }
})();
