(() => {
  "use strict";

  const fragment = location.hash.startsWith("#") ? location.hash.slice(1) : "";
  if (!fragment) return;

  const params = new URLSearchParams(fragment);
  const fileId = params.get("ipa") || "";
  const uploadToken = params.get("token") || "";
  const requestedName = params.get("name") || "application.ipa";

  // Remove the one-time capability from the visible URL and browser history immediately.
  history.replaceState(null, document.title, location.pathname + location.search);

  const setStatus = (message) => {
    const node = document.querySelector("#status");
    if (node) node.textContent = message;
  };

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

      const bytes = await response.blob();
      const safeName = requestedName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "application.ipa";
      const ipaFile = new File([bytes], safeName.toLowerCase().endsWith(".ipa") ? safeName : `${safeName}.ipa`, {
        type: "application/octet-stream",
      });
      const input = document.querySelector("#ipa");
      if (!(input instanceof HTMLInputElement)) {
        throw new Error("The SiLike IPA installer control was not found.");
      }
      const transfer = new DataTransfer();
      transfer.items.add(ipaFile);
      input.disabled = false;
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
