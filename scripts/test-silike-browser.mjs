#!/usr/bin/env node
// Boot the pinned SiLike browser runtime against the local RunEverything API.
// Uses Node's built-in WebSocket/CDP; no npm dependencies.
import {readFileSync, writeFileSync} from "node:fs";
import {createHash} from "node:crypto";

const options = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, args) => {
  if (value.startsWith("--")) pairs.push([value.slice(2), args[index + 1] ?? ""]);
  return pairs;
}, []));
const url = options.url || "http://127.0.0.1:8000/ios-runtime/";
const port = Number(options.cdp || 9333);
const timeoutMs = Math.max(30, Math.min(600, Number(options.timeout || 300))) * 1000;
const screenshotPath = options.shot || null;
const sampleScreenshotPath = options["sample-shot"] || null;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function findTarget() {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = targets.find(target => target.type === "page");
      if (page) return page;
    } catch {}
    await delay(250);
  }
  throw new Error(`Chrome DevTools did not respond on port ${port}`);
}

const target = await findTarget();
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, {once: true});
  socket.addEventListener("error", reject, {once: true});
});

let nextId = 0;
const pending = new Map();
const requestURLs = new Map();
const responseStatuses = new Map();
const graphicsFailures = [];
socket.addEventListener("message", event => {
  let message;
  try { message = JSON.parse(event.data); } catch { return; }
  if (message.id && pending.has(message.id)) {
    const request = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
    return;
  }
  if (message.method === "Runtime.consoleAPICalled") {
    const args = message.params.args || [];
    const text = args.map(arg => arg.value ?? arg.description ?? "").join(" ");
    if (text.trim()) console.log(`[page:${message.params.type}] ${text.slice(0, 400)}`);
    if (/NEO_DARWIN_GPU|NEO_METAL/i.test(text)
        && /device is lost|did not translate|host request .* failed|opcode=\\d+ error|OperationError/i.test(text)) {
      graphicsFailures.push({type: message.params.type, message: text.slice(0, 700)});
      if (graphicsFailures.length > 100) graphicsFailures.shift();
    }
  }
  if (message.method === "Network.requestWillBeSent") {
    const requestUrl = message.params.request.url;
    requestURLs.set(message.params.requestId, requestUrl);
    if (/root-image|parts\\.json|part\\.gz|resume_image/.test(requestUrl)) {
      console.log(`[network:request] ${message.params.request.method} ${requestUrl} type=${message.params.type || "unknown"} initiator=${message.params.initiator?.type || "unknown"}`);
    }
  }
  if (message.method === "Network.requestWillBeSentExtraInfo") {
    const requestId = message.params.requestId;
    const requestUrl = requestURLs.get(requestId) || "";
    if (/resume_image|api\/files\//.test(requestUrl)) {
      const headers = message.params.headers || {};
      const selected = {};
      for (const [key, value] of Object.entries(headers)) {
        if (/^origin$|^sec-fetch-(site|mode|dest)$|^referer$/i.test(key)) selected[key] = value;
      }
      console.log("[network:request-headers] " + JSON.stringify(selected));
    }
  }
  if (message.method === "Network.responseReceivedExtraInfo") {
    const requestUrl = requestURLs.get(message.params.requestId) || "";
    if (/resume_image|api\/files\//.test(requestUrl)) {
      const headers = message.params.headers || {};
      const selected = {};
      for (const [key, value] of Object.entries(headers)) {
        if (/^content-type$|^cross-origin-resource-policy$|^cross-origin-embedder-policy$|^cross-origin-opener-policy$|^x-content-type-options$|^content-security-policy$|^location$/i.test(key)) selected[key] = value;
      }
      console.log("[network:response-headers] " + JSON.stringify({
        statusCode: message.params.statusCode,
        headers: selected,
      }));
    }
  }
  if (message.method === "Network.responseReceived") {
    const response = message.params.response;
    if (/api\/files\/[a-f0-9]{32}\/ipa$/.test(response.url)) {
      responseStatuses.set(response.url, response.status);
    }
    if (/root-image|parts\.json|part\.gz|resume_image|api\/files\//.test(response.url)) {
      console.log(`[network:response] ${response.status} ${response.url}`);
    }
  }
});

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, {resolve, reject});
    socket.send(JSON.stringify({id, method, params}));
  });
}
async function evaluate(expression) {
  const response = await send("Runtime.evaluate", {expression, returnByValue: true, awaitPromise: false});
  if (response.exceptionDetails) {
    const details = response.exceptionDetails;
    const description = details.exception?.description || details.exception?.value || "";
    const location = details.lineNumber !== undefined ? ` at ${details.lineNumber + 1}:${(details.columnNumber || 0) + 1}` : "";
    return JSON.stringify({diagnosticError: `${details.text || "JavaScript evaluation failed"}${location} ${description}`.trim()});
  }
  return response.result?.value;
}

await send("Runtime.enable");
await send("Page.enable");
await send("Log.enable");
await send("Network.enable");
await send("Page.addScriptToEvaluateOnNewDocument", {
  source: `(() => {
    const NativeWorker = self.Worker;
    self.__silikeWorkerErrors = [];
    self.__silikePageErrors = [];
    self.__silikeIpaInputEvents = [];
    // Keep an unwrapped read method so this test can inspect persisted state while
    // the IPA bridge temporarily masks SiLike's sample-installer guard.
    self.__runeverythingNativeStorageGetItem = Storage.prototype.getItem;
    self.__runeverythingSamplesMarkerBeforeBridge = Reflect.apply(
      self.__runeverythingNativeStorageGetItem, localStorage, ["silike.samples"]
    );
    self.__silikeTouchQueue = {dispatches: [], pushCalls: [], enqueued: [], consumed: []};
    const silikeTouchQueues = new WeakSet();
    const nativeArrayPush = Array.prototype.push;
    const nativeArrayShift = Array.prototype.shift;
    self.__runeverythingPointerDispatchType = null;
    self.__runeverythingInputProbeWindow = false;
    for (const [eventName, type] of [["pointerdown", 1], ["pointermove", 2], ["pointerup", 3], ["pointercancel", 4]]) {
      document.addEventListener(eventName, event => {
        self.__runeverythingPointerDispatchType = type;
        Reflect.apply(nativeArrayPush, self.__silikeTouchQueue.dispatches, [{
          type, pointerType: event.pointerType || "", target: event.target?.id || "",
          button: Number.isInteger(event.button) ? event.button : null
        }]);
        queueMicrotask(() => {
          if (self.__runeverythingPointerDispatchType === type) {
            self.__runeverythingPointerDispatchType = null;
          }
        });
      }, true);
    }
    Array.prototype.push = function(...items) {
      const dispatchType = self.__runeverythingPointerDispatchType;
      const probeWindow = self.__runeverythingInputProbeWindow === true;
      if (probeWindow) {
        Reflect.apply(nativeArrayPush, self.__silikeTouchQueue.pushCalls, [{
          dispatchType,
          items: items.map(item => Array.isArray(item)
            ? {kind: "array", values: item.slice(0, 4)}
            : {kind: typeof item})
        }]);
      }
      if (probeWindow) {
        for (const item of items) {
          if (Array.isArray(item) && item.length === 4 && [1, 2, 3, 4].includes(item[0])
              && Number.isInteger(item[1]) && Number.isFinite(item[2]) && Number.isFinite(item[3])) {
            silikeTouchQueues.add(this);
            Reflect.apply(nativeArrayPush, self.__silikeTouchQueue.enqueued, [{
              type: item[0], finger: item[1], x: item[2], y: item[3], dispatchType
            }]);
          }
        }
      }
      return Reflect.apply(nativeArrayPush, this, items);
    };
    Array.prototype.shift = function(...args) {
      const tracked = silikeTouchQueues.has(this);
      const item = Reflect.apply(nativeArrayShift, this, args);
      if (tracked && Array.isArray(item) && item.length === 4) {
        Reflect.apply(nativeArrayPush, self.__silikeTouchQueue.consumed, [{
          type: item[0], finger: item[1], x: item[2], y: item[3]
        }]);
      }
      return item;
    };
    document.addEventListener("change", event => {
      const input = event.target;
      if (!(input instanceof HTMLInputElement) || input.id !== "ipa") return;
      const file = input.files?.[0];
      self.__silikeIpaInputEvents.push({
        type: "change", fileName: file?.name || "", fileSize: file?.size || 0,
        fileType: file?.type || "", filesCount: input.files?.length || 0,
        timestamp: Date.now()
      });
      if (self.__silikeIpaInputEvents.length > 20) self.__silikeIpaInputEvents.shift();
    }, true);
    addEventListener("error", event => self.__silikePageErrors.push({
      message: event.message, filename: event.filename, lineno: event.lineno, colno: event.colno
    }));
    addEventListener("unhandledrejection", event => self.__silikePageErrors.push({
      rejection: String(event.reason?.stack || event.reason || "")
    }));
    self.Worker = class DiagnosticWorker extends NativeWorker {
      constructor(url, options) {
        super(url, options);
        this.addEventListener("error", event => self.__silikeWorkerErrors.push({
          message: event.message, filename: event.filename,
          lineno: event.lineno, colno: event.colno, error: String(event.error || "")
        }));
        this.addEventListener("messageerror", event => self.__silikeWorkerErrors.push({
          messageerror: String(event)
        }));
      }
    };
    self.__silikeGpuProbe = {state: "pending"};
    if (!navigator.gpu) {
      self.__silikeGpuProbe = {available: false, reason: "navigator.gpu missing"};
    } else {
      navigator.gpu.requestAdapter({powerPreference: "high-performance"})
        .then(async adapter => {
          if (!adapter) return {available: false, reason: "requestAdapter returned null"};
          const info = adapter.info ? {
            vendor: adapter.info.vendor, architecture: adapter.info.architecture,
            device: adapter.info.device, description: adapter.info.description
          } : {};
          const features = [...adapter.features];
          try {
            const device = await adapter.requestDevice();
            return {available: true, device: !!device, info, features};
          } catch (error) {
            return {available: true, device: false, info, features, reason: error.name + ": " + error.message};
          }
        })
        .then(result => { self.__silikeGpuProbe = result; })
        .catch(error => { self.__silikeGpuProbe = {available: false, reason: error.name + ": " + error.message}; });
    }
    self.__silikeOpfsProbe = {state: "pending"};
    (async () => {
      try {
        const root = await navigator.storage.getDirectory();
        const directory = await root.getDirectoryHandle("runeverything-opfs-probe", {create: true});
        self.__silikeOpfsProbe = {ok: true, directory: directory.name};
      } catch (error) {
        self.__silikeOpfsProbe = {ok: false, name: error.name, message: error.message};
      }
    })();
    self.__silikeImageStorageProbe = {state: "pending"};
    (async () => {
      try {
        const response = await fetch("/ios-runtime/prepared.json", {cache: "no-store"});
        if (!response.ok) throw new Error("prepared.json HTTP " + response.status);
        const manifest = await response.json();
        const expectedBytes = manifest?.root?.bytes;
        const imageId = manifest?.root?.id;
        if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0
            || typeof imageId !== "string" || !/^[a-f0-9]{64}$/.test(imageId)) {
          throw new Error("Invalid prepared root-image metadata");
        }
        const root = await navigator.storage.getDirectory();
        const directory = await root.getDirectoryHandle("silike-images", {create: true});
        const imageName = "image-" + imageId;
        const deadline = Date.now() + 20 * 60 * 1000;
        let lastObservation = null;
        while (Date.now() < deadline) {
          try {
            const image = await (await directory.getFileHandle(imageName)).getFile();
            const marker = await (await directory.getFileHandle(imageName + ".ok")).getFile();
            const markerText = (await marker.text()).trim();
            const markerBytes = /^\\d+$/.test(markerText) ? Number(markerText) : null;
            if (image.size === expectedBytes && markerBytes === expectedBytes) {
              const persisted = typeof navigator.storage.persisted === "function"
                ? await navigator.storage.persisted().catch(() => false) : false;
              self.__silikeImageStorageProbe = {
                ok: true, imageName, actualBytes: image.size, markerBytes, expectedBytes, persisted
              };
              return;
            }
            // SiLike removes the previous marker before replacing the image. A read
            // taken during that transition can observe a stale marker or partial file;
            // keep polling instead of treating an intermediate snapshot as corruption.
            lastObservation = {
              actualBytes: image.size, markerText: markerText.slice(0, 80),
              markerBytes, expectedBytes
            };
            self.__silikeImageStorageProbe = {state: "checking", imageName, ...lastObservation};
          } catch (error) {
            if (error.name !== "NotFoundError") throw error;
            lastObservation = {missingEntry: error.message, expectedBytes};
          }
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        throw new Error("Timed out waiting for SiLike to persist its complete system image in OPFS: "
          + JSON.stringify(lastObservation));
      } catch (error) {
        self.__silikeImageStorageProbe = {ok: false, name: error.name, message: error.message};
      }
    })();
    self.__silikeWasmProbe = {state: "pending"};
    (async () => {
      try {
        const manifestResponse = await fetch("/ios-runtime/prepared.json", {cache: "no-store"});
        if (!manifestResponse.ok) throw new Error("prepared.json HTTP " + manifestResponse.status);
        const manifest = await manifestResponse.json();
        const runtimeId = manifest?.runtime?.id;
        const runtimeBase = manifest?.runtime?.base;
        if (typeof runtimeId !== "string" || !/^[a-f0-9]{64}$/.test(runtimeId)
            || runtimeBase !== "./runtime/" + runtimeId + "/") throw new Error("Invalid prepared.json runtime reference");
        const names = ["silike-runtime.wasm", "silike-shaders.wasm", "neo_wgsl.wasm"];
        const modules = await Promise.all(names.map(async name => {
          const response = await fetch("/ios-runtime/runtime/" + runtimeId + "/" + name, {cache: "no-store"});
          if (!response.ok) throw new Error(name + " HTTP " + response.status);
          const bytes = await response.arrayBuffer();
          const module = await WebAssembly.compile(bytes);
          return {name, ok: true, bytes: bytes.byteLength, imports: WebAssembly.Module.imports(module).length, exports: WebAssembly.Module.exports(module).length};
        }));
        self.__silikeWasmProbe = {ok: true, modules};
      } catch (error) {
        self.__silikeWasmProbe = {ok: false, error: error.name + ": " + error.message};
      }
    })();
    self.__silikeResumeFetchProbe = {state: "pending"};
    fetch("/ios-runtime/resume_image.js", {cache: "no-store"})
      .then(async response => ({
        ok: response.ok, status: response.status,
        contentType: response.headers.get("content-type"),
        corp: response.headers.get("cross-origin-resource-policy"),
        coep: response.headers.get("cross-origin-embedder-policy"),
        bodyLength: (await response.text()).length
      }))
      .then(result => { self.__silikeResumeFetchProbe = result; })
      .catch(error => { self.__silikeResumeFetchProbe = {error: error.name + ": " + error.message}; });
  })();`,
});
await send("Page.navigate", {url});

const expression = `JSON.stringify((() => {
  try {
    const el = id => document.getElementById(id);
    return {
    href: location.href,
    isolated: self.crossOriginIsolated === true,
    sharedArrayBuffer: typeof self.SharedArrayBuffer === "function",
    webgpu: !!navigator.gpu,
    gpuProbe: self.__silikeGpuProbe || {state: "not-run"},
    stage: el("preparation-stage")?.textContent || "",
    launcherVisible: !!el("launcher") && !el("launcher").hidden,
    apps: [...document.querySelectorAll("#installed .app")].map(node => ({
      bundle: node.getAttribute("data-bundle"),
      name: node.querySelector(".app-name")?.textContent || "",
    })),
    status: el("status")?.textContent || "",
    retryVisible: !!el("prepare-retry") && !el("prepare-retry").hidden,
    workerErrors: self.__silikeWorkerErrors || [],
    pageErrors: self.__silikePageErrors || [],
    opfsProbe: self.__silikeOpfsProbe || {state: "not-run"},
    imageStorageProbe: self.__silikeImageStorageProbe || {state: "not-run"},
    wasmProbe: self.__silikeWasmProbe || {state: "not-run"},
      resumeFetchProbe: self.__silikeResumeFetchProbe || {state: "not-run"},
    };
  } catch (error) {
    return {diagnosticError: String(error && (error.stack || error.message || error) || "unknown state-read error")};
  }
})())`;

const started = Date.now();
let last = "";
try {
  while (Date.now() - started < timeoutMs) {
    await delay(1500);
    const raw = await evaluate(expression);
    if (!raw) continue;
    const state = JSON.parse(raw);
    if (state.diagnosticError) {
      console.log("[state:read-error] " + String(state.diagnosticError).slice(0, 1000));
      continue; // Never terminate the browser while SiLike is downloading its system image.
    }
    const line = JSON.stringify({
      seconds: Math.round((Date.now() - started) / 1000),
      isolated: state.isolated,
      sharedArrayBuffer: state.sharedArrayBuffer,
      webgpu: state.webgpu,
      gpuProbe: state.gpuProbe,
      stage: state.stage,
      launcherVisible: state.launcherVisible,
      appCount: state.apps.length,
      status: state.status,
      retryVisible: state.retryVisible,
      opfsProbe: state.opfsProbe,
      imageStorageProbe: state.imageStorageProbe,
      wasmProbe: state.wasmProbe,
      resumeFetchProbe: state.resumeFetchProbe,
    });
    if (line !== last) {
      console.log(line);
      last = line;
    }
    if (state.retryVisible && !state.launcherVisible) {
      if (screenshotPath) {
        const shot = await send("Page.captureScreenshot", {format: "png", captureBeyondViewport: false});
        writeFileSync(screenshotPath, Buffer.from(shot.data, "base64"));
      }
      throw new Error(`SiLike preparation failed: ${state.stage || state.status}; workerErrors=${JSON.stringify(state.workerErrors)}; pageErrors=${JSON.stringify(state.pageErrors)}; opfs=${state.opfsProbe}`);
    }
    if (state.launcherVisible) {
      if (!state.isolated || !state.sharedArrayBuffer) {
        throw new Error("SiLike Home appeared without cross-origin isolation and SharedArrayBuffer.");
      }
      if (!state.gpuProbe?.available || !state.gpuProbe?.device) throw new Error("No usable WebGPU device: " + JSON.stringify(state.gpuProbe));
      if (!state.opfsProbe?.ok) throw new Error("OPFS unavailable: " + JSON.stringify(state.opfsProbe));
      if (state.imageStorageProbe?.state === "pending") continue;
      if (!state.imageStorageProbe?.ok) {
        if (state.imageStorageProbe?.state === "pending" || state.imageStorageProbe?.state === "checking") {
          continue;
        }
        throw new Error("SiLike's prepared system image was not fully persisted and verified in OPFS: " + JSON.stringify(state.imageStorageProbe));
      }
      if (!state.wasmProbe?.ok || state.wasmProbe.modules?.length !== 3) throw new Error("SiLike WASM compilation failed: " + JSON.stringify(state.wasmProbe));
      if (screenshotPath) {
        const shot = await send("Page.captureScreenshot", {format: "png", captureBeyondViewport: false});
        writeFileSync(screenshotPath, Buffer.from(shot.data, "base64"));
      }
      console.log("SILIKE HOME BOOT PASSED", JSON.stringify(state));
      process.exitCode = 0;

      if (options["external-ipa"]) {
        const ipaPath = options["external-ipa"];
        const ipaBytes = readFileSync(ipaPath);
        const ipaName = options["external-ipa-name"] || "RunEverything-External-Test.ipa";
        const expectedSha256 = createHash("sha256").update(ipaBytes).digest("hex");
        const apiBase = new URL(options.url || url).origin;
        const form = new FormData();
        form.append("file", new Blob([ipaBytes], {type: "application/octet-stream"}), ipaName);
        const uploadResponse = await fetch(new URL("/api/files/ipa", apiBase), {method: "POST", body: form});
        const upload = await uploadResponse.json();
        if (!uploadResponse.ok) throw new Error("External IPA upload failed: " + JSON.stringify(upload));
        if (upload.sha256 !== expectedSha256 || upload.size !== ipaBytes.length) {
          throw new Error("External IPA upload integrity mismatch: " + JSON.stringify({
            expectedSha256, actualSha256: upload.sha256, expectedBytes: ipaBytes.length, actualBytes: upload.size
          }));
        }
        console.log("EXTERNAL IPA UPLOAD VERIFIED", JSON.stringify({
          filename: upload.filename, size: upload.size, sha256: upload.sha256,
          bundle: upload.metadata?.["Bundle Identifier"]
        }));

        const expectedBundle = options["external-ipa-bundle"] || upload.metadata?.["Bundle Identifier"] || "";
        const originalBundle = options["external-ipa-original-bundle"] || "";
        const expectedDisplayName = options["external-ipa-display-name"] || "";
        if (!expectedBundle) throw new Error("External IPA test requires a bundle identifier.");
        if (originalBundle && expectedBundle === originalBundle) {
          throw new Error("External IPA test bundle must differ from the bundled sample identifier.");
        }
        const beforeInstallRaw = await evaluate(`JSON.stringify([...document.querySelectorAll("#installed .app[data-bundle]")].map(node => ({
          bundle: node.getAttribute("data-bundle"),
          name: node.querySelector(".app-name")?.textContent || ""
        })))`);
        const appsBeforeInstall = beforeInstallRaw ? JSON.parse(beforeInstallRaw) : [];
        if (appsBeforeInstall.some(app => app.bundle === expectedBundle)) {
          throw new Error("External IPA bundle already existed in SiLike before installation: " + JSON.stringify({
            expectedBundle, appsBeforeInstall
          }));
        }
        console.log("EXTERNAL IPA BUNDLE UNIQUENESS VERIFIED", JSON.stringify({
          expectedBundle, originalBundle, expectedDisplayName, appsBeforeInstall
        }));

        // Exercise the real first-visit path: the bridge must serialize the external
        // IPA install against SiLike's optional sample installer, even without timing=1.
        const transferUrl = new URL(options.url || url);
        transferUrl.pathname = "/ios-runtime/";
        transferUrl.searchParams.delete("timing");
        transferUrl.searchParams.set("present", "readback");
        transferUrl.hash = new URLSearchParams({
          ipa: upload.id, token: upload.upload_token, name: upload.filename
        }).toString();
        await send("Page.navigate", {url: transferUrl.toString()});
        const transferDeadline = Date.now() + 180000;
        let transferState = null;
        while (Date.now() < transferDeadline) {
          await delay(500);
          const rawTransfer = await evaluate(`JSON.stringify((() => {
            const input = document.querySelector("#ipa");
            const launcher = document.querySelector("#launcher");
            return {
              inputFound: input instanceof HTMLInputElement,
              inputDisabled: input?.disabled ?? true,
              inputCleared: !input?.files?.length,
              inputEvents: self.__silikeIpaInputEvents || [],
              samplesMarkerBefore: self.__runeverythingSamplesMarkerBeforeBridge ?? null,
              samplesMarkerAfter: Reflect.apply(
                self.__runeverythingNativeStorageGetItem, localStorage, ["silike.samples"]
              ),
              samplesManifestRequested: performance.getEntriesByType("resource")
                .some(entry => entry.name.includes("/samples.json")),
              launcherReady: !!launcher && !launcher.hidden,
              installedApps: [...document.querySelectorAll("#installed .app[data-bundle]")].map(node => ({
                bundle: node.getAttribute("data-bundle"),
                name: node.querySelector(".app-name")?.textContent || ""
              })),
              statusFound: !!document.querySelector("#status"),
              status: document.querySelector("#status")?.textContent || "",
              pageErrors: self.__silikePageErrors || [],
              isolated: self.crossOriginIsolated === true,
              href: location.href,
              hash: location.hash,
              bridgeScript: [...document.scripts].some(script => script.src.endsWith("/ios-runtime-bridge.js")),
              bridgeResources: performance.getEntriesByType("resource")
                .map(entry => entry.name).filter(name => /ios-runtime-bridge|api\\/files/.test(name)).slice(-10),
              scripts: [...document.scripts].map(script => script.src).filter(Boolean).slice(-12)
            };
          })())`);
          transferState = rawTransfer ? JSON.parse(rawTransfer) : null;
          const expectedDownloadUrl = new URL(`/api/files/${upload.id}/ipa`, apiBase).toString();
          const transferRequested = (transferState?.bridgeResources || []).includes(expectedDownloadUrl);
          const transferResponse = responseStatuses.get(expectedDownloadUrl);
          const installStatus = /App installed\.?/i.test(transferState?.status || "");
          const inputEvent = (transferState?.inputEvents || []).find(event =>
            event.fileSize === upload.size && event.fileName === upload.filename && event.filesCount === 1);
          if (transferRequested && transferResponse === 200 && installStatus && inputEvent
              && transferState?.inputCleared
              && transferState?.installedApps?.some(app => app.bundle === expectedBundle)) break;
        }
        const installedApp = transferState?.installedApps?.find(app => app.bundle === expectedBundle);
        const expectedDownloadUrl = new URL(`/api/files/${upload.id}/ipa`, apiBase).toString();
        const transferResponse = responseStatuses.get(expectedDownloadUrl);
        const inputEvent = (transferState?.inputEvents || []).find(event =>
          event.fileSize === upload.size && event.fileName === upload.filename && event.filesCount === 1);
        if (!transferState?.bridgeScript || !installedApp
            || !(transferState.bridgeResources || []).includes(expectedDownloadUrl)
            || transferResponse !== 200 || !inputEvent || !transferState.inputCleared
            || !/App installed\.?/i.test(transferState.status || "")) {
          throw new Error("External IPA did not demonstrably reach SiLike's installer input: " + JSON.stringify({
            transferState, expectedDownloadUrl, transferResponse,
            expectedInput: {fileName: upload.filename, fileSize: upload.size}
          }));
        }
        if (appsBeforeInstall.some(app => app.bundle === installedApp.bundle)) {
          throw new Error("SiLike did not add a new app bundle after the external IPA install: " + JSON.stringify({
            installedApp, appsBeforeInstall
          }));
        }
        if (expectedDisplayName && installedApp.name !== expectedDisplayName) {
          throw new Error("SiLike installed the external bundle with an unexpected display name: " + JSON.stringify({
            expectedDisplayName, installedApp
          }));
        }
        if (transferState.samplesManifestRequested
            || transferState.samplesMarkerAfter !== transferState.samplesMarkerBefore) {
          throw new Error("SiLike's bundled sample installer was not safely deferred during external IPA install: "
            + JSON.stringify({
              samplesMarkerBefore: transferState.samplesMarkerBefore,
              samplesMarkerAfter: transferState.samplesMarkerAfter,
              samplesManifestRequested: transferState.samplesManifestRequested
            }));
        }
        if (!transferState.isolated) throw new Error("External IPA transfer ran without cross-origin isolation.");
        const replay = await fetch(new URL(`/api/files/${upload.id}/ipa`, apiBase), {
          headers: {Authorization: `Bearer ${upload.upload_token}`}
        });
        if (![401, 404].includes(replay.status)) {
          throw new Error("External IPA one-time capability was reusable; replay status=" + replay.status);
        }
        console.log("EXTERNAL IPA INSTALL PASSED", JSON.stringify({
          installedApp, appsBeforeInstall, installerInputEvent: inputEvent,
          inputClearedBySiLike: transferState.inputCleared,
          status: transferState.status, isolated: transferState.isolated,
          replayStatus: replay.status
        }));
        process.exitCode = 0;
      }

      if (options["launch-sample"] === "true") {
        const sampleDeadline = Date.now() + 180000;
        let sampleApps = [];
        let previousBundleList = "";
        let bundleListStableSince = Date.now();
        while (Date.now() < sampleDeadline) {
          await delay(1000);
          const rawApps = await evaluate(`JSON.stringify([...document.querySelectorAll("#installed .app[data-bundle]")].map(node => ({
            bundle: node.getAttribute("data-bundle"),
            name: node.querySelector(".app-name")?.textContent || ""
          })))`);
          sampleApps = rawApps ? JSON.parse(rawApps) : [];
          const bundleList = sampleApps.map(app => app.bundle).join(",");
          if (bundleList !== previousBundleList) {
            previousBundleList = bundleList;
            bundleListStableSince = Date.now();
          }
          if (sampleApps.length && Date.now() - bundleListStableSince >= 8000) break;
        }
        if (!sampleApps.length) throw new Error("SiLike Home booted but no bundled sample IPA was installed.");
        console.log("Bundled sample list settled:", JSON.stringify(sampleApps));

        const requestedSampleName = options["sample-name"] || "";
        const candidateApps = requestedSampleName
          ? sampleApps.filter(app => app.name.toLowerCase() === requestedSampleName.toLowerCase())
          : sampleApps;
        if (!candidateApps.length) {
          throw new Error("Requested bundled sample IPA is not in Home: " + requestedSampleName);
        }

        const attempts = [];
        let renderedSample = null;
        let renderedState = null;
        for (const sample of candidateApps) {
          graphicsFailures.length = 0;
          const clicked = await evaluate(`(() => {
            const app = [...document.querySelectorAll("#installed .app[data-bundle]")].find(
              node => node.getAttribute("data-bundle") === ${JSON.stringify(sample.bundle)}
            );
            if (!app || app.disabled) return false;
            app.click();
            return true;
          })()`);
          if (!clicked) {
            attempts.push({sample, result: "icon-click-failed"});
            continue;
          }

          const launchDeadline = Date.now() + 25000;
          let launchState = null;
          let frameFirstSeen = 0;
          let failureReason = "no-presented-frame";
          while (Date.now() < launchDeadline) {
            await delay(1000);
            const rawLaunch = await evaluate(`JSON.stringify((() => {
              const el = id => document.getElementById(id);
              const screen = el("screen");
              const gpu = el("gpu-screen");
              const frame = screen?.dataset.frame || gpu?.dataset.frame || "";
              const alert = el("alert");
              return {
                leaveVisible: !!el("leave") && !el("leave").hidden,
                cardVisible: !!el("card") && !el("card").hidden,
                screenVisible: !!screen && !screen.hidden,
                gpuVisible: !!gpu && !gpu.hidden,
                frame,
                frameNumber: Number(frame) || 0,
                alertVisible: !!alert && !alert.hidden,
                alertText: alert?.textContent?.trim() || "",
                status: el("status")?.textContent || ""
              };
            })())`);
            launchState = rawLaunch ? JSON.parse(rawLaunch) : null;
            const framePresented = !!launchState
              && (launchState.screenVisible || launchState.gpuVisible)
              && launchState.frameNumber > 0;

            if (graphicsFailures.length) {
              failureReason = "Metal/WebGPU rendering errors";
              break;
            }
            if (launchState?.alertVisible && launchState.alertText) {
              failureReason = "runtime alert: " + launchState.alertText;
              break;
            }
            if (framePresented && frameFirstSeen === 0) frameFirstSeen = Date.now();
            if (framePresented && Date.now() - frameFirstSeen >= 5000) {
              failureReason = "";
              break;
            }
            if (!launchState?.leaveVisible && frameFirstSeen === 0 && launchState?.status) {
              failureReason = "app exited before its first frame: " + launchState.status;
              break;
            }
          }

          const framePresented = !!launchState
            && (launchState.screenVisible || launchState.gpuVisible)
            && launchState.frameNumber > 0;
          const passed = framePresented
            && !graphicsFailures.length
            && frameFirstSeen > 0
            && Date.now() - frameFirstSeen >= 5000;

          attempts.push({
            sample,
            passed,
            failure: passed ? null : failureReason,
            launchState,
            graphicsFailures: graphicsFailures.slice(),
          });

          if (passed) {
            renderedSample = sample;
            renderedState = launchState;
            break;
          }

          if (sampleScreenshotPath) {
            const failedShot = await send("Page.captureScreenshot", {format: "png", captureBeyondViewport: false});
            writeFileSync(sampleScreenshotPath, Buffer.from(failedShot.data, "base64"));
          }

          // A lost WebGPU device can leave the guest's Leave button inert.
          // Reload the same origin: OPFS keeps the installed sample IPAs and
          // the browser creates a fresh WebGPU device for the next attempt.
          await send("Page.navigate", {url});
          const homeDeadline = Date.now() + 90000;
          let homeRestored = false;
          let homeState = null;
          let previousList = "";
          let listStableSince = Date.now();
          while (Date.now() < homeDeadline) {
            await delay(1000);
            let homeRaw = null;
            try {
              homeRaw = await evaluate(expression);
            } catch (error) {
              console.log("[recovery:evaluate] " + String(error).slice(0, 300));
              continue;
            }
            homeState = homeRaw ? JSON.parse(homeRaw) : null;
            if (!homeState?.launcherVisible || homeState?.diagnosticError) continue;
            const currentList = (homeState.apps || [])
              .filter(app => app.bundle)
              .map(app => app.bundle)
              .join(",");
            if (!currentList) continue;
            if (currentList !== previousList) {
              previousList = currentList;
              listStableSince = Date.now();
            } else if (Date.now() - listStableSince >= 5000) {
              homeRestored = true;
              break;
            }
          }
          if (!homeRestored) {
            attempts[attempts.length - 1].recovery = "home-not-restored-after-reload";
            break;
          }
          graphicsFailures.length = 0;
        }

        if (!renderedSample) {
          throw new Error("SiLike booted Home, but no bundled IPA produced a stable rendered frame: " + JSON.stringify(attempts));
        }
        if (sampleScreenshotPath) {
          const sampleShot = await send("Page.captureScreenshot", {format: "png", captureBeyondViewport: false});
          writeFileSync(sampleScreenshotPath, Buffer.from(sampleShot.data, "base64"));
        }

        // Exercise SiLike's actual canvas pointer listeners with Chrome input events.
        // The listeners enqueue touch records for the guest's _silike_touch WASM export.
        const pointerProbeRaw = await evaluate(`JSON.stringify((() => {
          const canvas = [document.querySelector("#screen"), document.querySelector("#gpu-screen")]
            .find(node => node && !node.hidden);
          if (!canvas) return {ok: false, reason: "no-visible-app-canvas"};
          self.__runeverythingInputProbeWindow = true;
          self.__runeverythingPointerEvents = [];
          const record = event => self.__runeverythingPointerEvents.push({
            type: event.type, pointerType: event.pointerType
          });
          canvas.addEventListener("pointerdown", record, {once: true});
          canvas.addEventListener("pointerup", record, {once: true});
          const rect = canvas.getBoundingClientRect();
          if (!rect.width || !rect.height) return {ok: false, reason: "empty-app-canvas"};
          return {
            ok: true, canvas: canvas.id,
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2
          };
        })())`);
        const pointerProbe = pointerProbeRaw ? JSON.parse(pointerProbeRaw) : null;
        if (!pointerProbe?.ok) {
          throw new Error("SiLike app input probe could not locate its visible canvas: " + JSON.stringify(pointerProbe));
        }
        await send("Input.dispatchMouseEvent", {
          type: "mouseMoved", x: pointerProbe.x, y: pointerProbe.y, button: "none"
        });
        await send("Input.dispatchMouseEvent", {
          type: "mousePressed", x: pointerProbe.x, y: pointerProbe.y, button: "left", clickCount: 1
        });
        await send("Input.dispatchMouseEvent", {
          type: "mouseReleased", x: pointerProbe.x, y: pointerProbe.y, button: "left", clickCount: 1
        });
        await delay(500);
        const pointerEventsRaw = await evaluate("JSON.stringify(self.__runeverythingPointerEvents || [])");
        const pointerEvents = pointerEventsRaw ? JSON.parse(pointerEventsRaw) : [];
        if (!pointerEvents.some(event => event.type === "pointerdown" && event.pointerType === "mouse")
            || !pointerEvents.some(event => event.type === "pointerup" && event.pointerType === "mouse")) {
          throw new Error("Chrome pointer input did not reach SiLike's app canvas: " + JSON.stringify({
            pointerProbe, pointerEvents
          }));
        }
        const postInputRaw = await evaluate(`JSON.stringify((() => {
          const screen = document.querySelector("#screen");
          const gpu = document.querySelector("#gpu-screen");
          const frame = screen?.dataset.frame || gpu?.dataset.frame || "";
          return {
            frameNumber: Number(frame) || 0,
            screenVisible: !!screen && !screen.hidden,
            gpuVisible: !!gpu && !gpu.hidden
          };
        })())`);
        const postInput = postInputRaw ? JSON.parse(postInputRaw) : null;
        if (!postInput || postInput.frameNumber <= 0 || (!postInput.screenVisible && !postInput.gpuVisible)) {
          throw new Error("SiLike app stopped presenting frames after pointer input: " + JSON.stringify(postInput));
        }
        const touchQueueRaw = await evaluate(`JSON.stringify((() => {
          self.__runeverythingInputProbeWindow = false;
          const leave = document.querySelector("#leave");
          return {
            ...(self.__silikeTouchQueue || {}),
            pointerDispatchType: self.__runeverythingPointerDispatchType,
            leaveDisabled: !!leave?.disabled,
            leaveHidden: !!leave?.hidden
          };
        })())`);
        const touchQueue = touchQueueRaw ? JSON.parse(touchQueueRaw) : {};
        const consumedDown = (touchQueue.consumed || []).some(item => item.type === 1);
        const consumedUp = (touchQueue.consumed || []).some(item => item.type === 3);
        const queuedDown = (touchQueue.enqueued || []).some(item => item.type === 1);
        const queuedUp = (touchQueue.enqueued || []).some(item => item.type === 3);
        if (!queuedDown || !queuedUp || !consumedDown || !consumedUp) {
          throw new Error("SiLike guest _silike_touch queue did not consume both pointer records: " + JSON.stringify({
            pointerProbe, pointerEvents, touchQueue, postInput
          }));
        }
        console.log("SILIKE IPA GUEST INPUT CONSUMED PASSED", JSON.stringify({
          pointerProbe, pointerEvents, touchQueue, postInput
        }));
        console.log("SILIKE IPA POINTER INPUT PASSED", JSON.stringify({
          pointerProbe, pointerEvents, postInput
        }));
        console.log("SILIKE IPA APP RENDER PASSED", JSON.stringify({
          sample: renderedSample,
          launchState: renderedState,
          attempts,
        }));

        // Verify that the installed IPA and its guest app data survive a full page reload.
        // SiLike owns the OPFS disk; this checks reload persistence, not eviction immunity.
        await send("Page.navigate", {url: options.url || url});
        const reloadHomeDeadline = Date.now() + 120000;
        let reloadHome = null;
        while (Date.now() < reloadHomeDeadline) {
          await delay(1000);
          const raw = await evaluate(expression);
          reloadHome = raw ? JSON.parse(raw) : null;
          if (reloadHome?.diagnosticError) {
            throw new Error("SiLike failed while restoring the guest after reload: "
              + JSON.stringify(reloadHome.diagnosticError));
          }
          if (reloadHome?.launcherVisible
              && (reloadHome.apps || []).some(app => app.bundle === renderedSample.bundle)) {
            break;
          }
        }
        if (!reloadHome?.launcherVisible
            || !(reloadHome.apps || []).some(app => app.bundle === renderedSample.bundle)) {
          throw new Error("The externally installed IPA did not survive a browser reload: " + JSON.stringify({
            expectedBundle: renderedSample.bundle,
            launcherVisible: reloadHome?.launcherVisible,
            apps: reloadHome?.apps || [],
            imageStorageProbe: reloadHome?.imageStorageProbe || null
          }));
        }

        const relaunched = await evaluate(`(() => {
          const app = [...document.querySelectorAll("#installed .app[data-bundle]")].find(
            node => node.getAttribute("data-bundle") === ${JSON.stringify(renderedSample.bundle)}
          );
          if (!app || app.disabled) return false;
          app.click();
          return true;
        })()`);
        if (!relaunched) {
          throw new Error("The IPA remained listed after reload but could not be launched again: "
            + JSON.stringify({bundle: renderedSample.bundle, apps: reloadHome.apps}));
        }
        const reloadLaunchDeadline = Date.now() + 25000;
        let reloadLaunch = null;
        let reloadFrameFirstSeen = 0;
        while (Date.now() < reloadLaunchDeadline) {
          await delay(1000);
          const raw = await evaluate(`JSON.stringify((() => {
            const screen = document.querySelector("#screen");
            const gpu = document.querySelector("#gpu-screen");
            const alert = document.querySelector("#alert");
            const frame = screen?.dataset.frame || gpu?.dataset.frame || "";
            return {
              screenVisible: !!screen && !screen.hidden,
              gpuVisible: !!gpu && !gpu.hidden,
              frameNumber: Number(frame) || 0,
              alertVisible: !!alert && !alert.hidden,
              alertText: alert?.textContent?.trim() || ""
            };
          })())`);
          reloadLaunch = raw ? JSON.parse(raw) : null;
          if (reloadLaunch?.alertVisible) {
            throw new Error("The IPA failed on its post-reload launch: " + JSON.stringify(reloadLaunch));
          }
          const frameVisible = reloadLaunch?.frameNumber > 0
            && (reloadLaunch.screenVisible || reloadLaunch.gpuVisible);
          if (frameVisible && reloadFrameFirstSeen === 0) reloadFrameFirstSeen = Date.now();
          if (frameVisible && Date.now() - reloadFrameFirstSeen >= 3000) break;
        }
        if (!reloadLaunch || reloadLaunch.frameNumber <= 0
            || (!reloadLaunch.screenVisible && !reloadLaunch.gpuVisible)
            || Date.now() - reloadFrameFirstSeen < 3000) {
          throw new Error("The IPA did not render again after the browser reload: " + JSON.stringify(reloadLaunch));
        }
        console.log("SILIKE IPA RELOAD PERSISTENCE PASSED", JSON.stringify({
          bundle: renderedSample.bundle,
          name: renderedSample.name,
          launcherVisible: reloadHome.launcherVisible,
          persistedApps: reloadHome.apps,
          reloadLaunch
        }));
      }
      break;
    }
  }
  if (process.exitCode !== 0) {
    throw new Error(`Timed out after ${timeoutMs / 1000}s waiting for SiLike Home.`);
  }
} finally {
  socket.close();
}
