#!/usr/bin/env node
// Boot the pinned SiLike browser runtime against the local RunEverything API.
// Uses Node's built-in WebSocket/CDP; no npm dependencies.
import {readFileSync, readdirSync, writeFileSync} from "node:fs";
import {join} from "node:path";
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
const metalProbeDirectory = options["metal-probe-dir"] || null;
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
let touchInstrumentation = {status: "waiting-for-silike-module"};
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
  if (message.method === "Page.javascriptDialogOpening") {
    const dialog = message.params;
    if (dialog.type === "confirm" && /^Clear this IPA session\\?/.test(dialog.message || "")) {
      void send("Page.handleJavaScriptDialog", {accept: true}).catch(error => {
        console.log("[dialog:error] " + error.message);
      });
    }
  }
  if (message.method === "Fetch.requestPaused") {
    const paused = message.params;
    const requestId = paused.requestId;
    const requestUrl = paused.request?.url || "";
    if (!/\/ios-runtime\/silike\.js(?:[?#]|$)/.test(requestUrl) || !paused.responseStatusCode) {
      void send("Fetch.continueResponse", {requestId}).catch(error => {
        touchInstrumentation = {status: "error", reason: "Could not continue intercepted response: " + error.message};
      });
    } else {
      void (async () => {
        try {
          const response = await send("Fetch.getResponseBody", {requestId});
          const original = response.base64Encoded
            ? Buffer.from(response.body, "base64").toString("utf8")
            : response.body;
          const needle = "    const mod = run.module;\n    while (pending.length && mod._silike_touch(...pending[0])) pending.shift();";
          const replacement = [
            "    const mod = run.module;",
            "    if (self.__runeverythingTouchProbeEnabled && !run.runeverythingTouchProbeInstalled) {",
            "        const probe = self.__runeverythingTouchProbe = {initialPending: pending.length, pending: pending.length, calls: [], installed: true};",
            "        const originalTouch = mod._silike_touch;",
            "        mod._silike_touch = function (...args) {",
            "            const accepted = originalTouch.apply(this, args);",
            "            probe.calls.push({type: Number(args[0]), accepted: Boolean(accepted)});",
            "            if (probe.calls.length > 100) probe.calls.shift();",
            "            return accepted;",
            "        };",
            "        run.runeverythingTouchProbeInstalled = true;",
            "    }",
            "    while (pending.length && mod._silike_touch(...pending[0])) pending.shift();",
            "    if (self.__runeverythingTouchProbeEnabled && self.__runeverythingTouchProbe) self.__runeverythingTouchProbe.pending = pending.length;"
          ].join("\n");
          if (original.split(needle).length - 1 !== 1) {
            throw new Error("Pinned SiLike paint/touch instrumentation anchor was not unique.");
          }
          const modified = original.replace(needle, replacement);
          const headers = (paused.responseHeaders || []).filter(header =>
            !/^(content-length|content-encoding|content-md5|etag)$/i.test(header.name)
          );
          await send("Fetch.fulfillRequest", {
            requestId,
            responseCode: paused.responseStatusCode,
            responsePhrase: paused.responseStatusText,
            responseHeaders: headers,
            body: Buffer.from(modified, "utf8").toString("base64")
          });
          touchInstrumentation = {status: "patched", url: requestUrl, originalBytes: Buffer.byteLength(original), patchedBytes: Buffer.byteLength(modified)};
          console.log("[instrumentation] Patched pinned SiLike module to observe guest _silike_touch consumption.");
        } catch (error) {
          touchInstrumentation = {status: "error", reason: String(error?.stack || error)};
          console.log("[instrumentation:error] " + touchInstrumentation.reason.slice(0, 1000));
          try { await send("Fetch.continueResponse", {requestId}); } catch {}
        }
      })();
    }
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
async function evaluate(expression, awaitPromise = false) {
  const response = await send("Runtime.evaluate", {expression, returnByValue: true, awaitPromise});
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
await send("Fetch.enable", {
  patterns: [{urlPattern: "*://*/ios-runtime/silike.js*", requestStage: "Response"}]
});
await send("Page.addScriptToEvaluateOnNewDocument", {
  source: `(() => {
    const NativeWorker = self.Worker;
    self.__silikeWorkerErrors = [];
    self.__silikePageErrors = [];
    self.__silikeIpaInputEvents = [];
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
            self.__silikeGpuProbeDevice = device;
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
        let lastObservation = {state: "waiting-for-image-and-marker"};
        while (Date.now() < deadline) {
          if (document.querySelector("#prepare-retry")?.hidden === false) {
            throw new Error("SiLike displayed its system-preparation retry control before the image was verified.");
          }
          try {
            const image = await (await directory.getFileHandle(imageName)).getFile();
            const marker = await (await directory.getFileHandle(imageName + ".ok")).getFile();
            const markerBytes = Number(await marker.text());
            lastObservation = {
              actualBytes: image.size, markerBytes, expectedBytes,
              matches: image.size === expectedBytes && markerBytes === expectedBytes
            };
            // The image worker writes the large OPFS file before its final .ok marker.
            // Do not fail on a transient snapshot taken while the browser is committing it.
            if (lastObservation.matches) {
              const persisted = typeof navigator.storage.persisted === "function"
                ? await navigator.storage.persisted().catch(() => false) : false;
              self.__silikeImageStorageProbe = {
                ok: true, imageName, actualBytes: image.size, markerBytes, expectedBytes, persisted
              };
              return;
            }
          } catch (error) {
            if (error.name !== "NotFoundError") throw error;
            lastObservation = {state: "waiting-for-image-and-marker", name: error.name};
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
      if (state.gpuProbe?.available === false || (state.gpuProbe?.available && state.gpuProbe.device === false)) {
        throw new Error("No usable WebGPU device: " + JSON.stringify(state.gpuProbe));
      }
      if (!state.gpuProbe?.available || !state.gpuProbe?.device) continue;
      if (state.opfsProbe?.ok === false) throw new Error("OPFS unavailable: " + JSON.stringify(state.opfsProbe));
      if (!state.opfsProbe?.ok) continue;
      if (state.imageStorageProbe?.ok === false) {
        throw new Error("SiLike's prepared system image could not be persisted and verified in OPFS: "
          + JSON.stringify(state.imageStorageProbe));
      }
      if (!state.imageStorageProbe?.ok) continue;
      if (state.wasmProbe?.ok === false) throw new Error("SiLike WASM compilation failed: " + JSON.stringify(state.wasmProbe));
      if (!state.wasmProbe?.ok) continue;
      if (state.wasmProbe.modules?.length !== 3) throw new Error("SiLike WASM module count mismatch: " + JSON.stringify(state.wasmProbe));
      if (screenshotPath) {
        const shot = await send("Page.captureScreenshot", {format: "png", captureBeyondViewport: false});
        writeFileSync(screenshotPath, Buffer.from(shot.data, "base64"));
      }
      console.log("SILIKE HOME BOOT PASSED", JSON.stringify(state));
      process.exitCode = 0;

      if (metalProbeDirectory) {
        const names = readdirSync(metalProbeDirectory)
          .filter(name => name.toLowerCase().endsWith(".metallib"))
          .sort();
        if (!names.length) throw new Error("Metal browser probe directory contains no .metallib files.");
        const files = names.map(name => {
          const bytes = readFileSync(join(metalProbeDirectory, name));
          return {name, base64: bytes.toString("base64"), bytes: bytes.byteLength};
        });
        const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
        if (totalBytes > 16 * 1024 * 1024) {
          throw new Error("Extracted Triangle metallibs exceed the 16 MiB browser-probe limit.");
        }
        const payload = JSON.stringify(files);
        const metalProbeRaw = await evaluate(`(async () => {
          const device = self.__silikeGpuProbeDevice;
          if (!device) throw new Error("WebGPU diagnostic device was not retained.");
          const bridgeUrl = new URL("./metal2vulkan_bridge.js", location.href);
          const bridge = await import(bridgeUrl.href);
          await bridge.default(new URL("./metal2vulkan_bridge_bg.wasm", bridgeUrl));
          const files = ${payload};
          const results = [];
          let foundPair = false;
          for (const file of files) {
            const binary = Uint8Array.from(atob(file.base64), character => character.charCodeAt(0));
            const inventory = JSON.parse(bridge.inspect_metallib(binary));
            const vertex = inventory.functions.find(item => item.name === "triangle_vertex" && item.stage === "vertex");
            const fragment = inventory.functions.find(item => item.name === "triangle_fragment" && item.stage === "fragment");
            if (!vertex || !fragment) continue;
            foundPair = true;
            const reflections = {};
            const modules = {};
            for (const entry of [vertex, fragment]) {
              const reflection = JSON.parse(bridge.compile_metallib_function(binary, entry.name));
              if (reflection.stage !== entry.stage || !reflection.wgsl || !reflection.entry) {
                throw new Error("Metal bridge returned incomplete " + entry.stage + " reflection for " + entry.name);
              }
              const prefixMatch = reflection.wgsl.match(/^(?:enable [^;]*;\\s*)*/);
              const prefix = prefixMatch?.[0] ?? "";
              const code = prefix + "diagnostic(off, derivative_uniformity);\\n"
                + reflection.wgsl.slice(prefix.length);
              const module = device.createShaderModule({code});
              const compilation = await module.getCompilationInfo();
              const errors = compilation.messages.filter(message => message.type === "error");
              if (errors.length) {
                throw new Error(entry.name + " failed WebGPU shader validation: " + errors[0].message);
              }
              reflections[entry.stage] = reflection;
              modules[entry.stage] = module;
              results.push({
                file: file.name, entry: entry.name, stage: reflection.stage,
                wgslBytes: new TextEncoder().encode(reflection.wgsl).byteLength,
                bindings: reflection.entryBindings?.length ?? 0,
                vertexInputs: reflection.vertexInputs?.length ?? 0,
                varyings: reflection.varyings?.length ?? 0,
                colorOutputs: reflection.colorOutputs?.length ?? 0,
                diagnostics: compilation.messages.filter(message => message.type === "warning").length
              });
            }
            const vertexBuffers = (reflections.vertex.vertexInputs ?? []).map(input => {
              const scalar = String(input.scalar ?? "");
              const kind = /kind:\\s*(Float|Sint|Uint)\\b/.exec(scalar)?.[1];
              const widthBytes = Number(/width:\\s*(\\d+)/.exec(scalar)?.[1]);
              const components = Number(input.components);
              const base = {Float: "float", Sint: "sint", Uint: "uint"}[kind];
              const supportedWidths = {
                1: ["uint8", "sint8", "unorm8", "snorm8"],
                2: ["uint16", "sint16", "unorm16", "snorm16", "float16"],
                4: ["float32", "sint32", "uint32"]
              };
              const prefix = base && supportedWidths[widthBytes]?.find(value => value.startsWith(base));
              if (!prefix || !Number.isInteger(components) || components < 1 || components > 4) {
                throw new Error("Triangle vertex input needs an unsupported Metal scalar format: " + JSON.stringify(input));
              }
              const format = components === 1 ? prefix : prefix + "x" + components;
              const allowed = new Set([
                "uint8x2", "uint8x4", "sint8x2", "sint8x4", "unorm8x2", "unorm8x4",
                "snorm8x2", "snorm8x4", "uint16x2", "uint16x4", "sint16x2", "sint16x4",
                "unorm16x2", "unorm16x4", "snorm16x2", "snorm16x4", "float16x2", "float16x4",
                "float32", "float32x2", "float32x3", "float32x4", "sint32", "sint32x2",
                "sint32x3", "sint32x4", "uint32", "uint32x2", "uint32x3", "uint32x4"
              ]);
              if (!allowed.has(format)) {
                throw new Error("Triangle vertex input maps to unsupported WebGPU vertex format " + format);
              }
              return {
                arrayStride: widthBytes * components,
                attributes: [{shaderLocation: input.location, offset: 0, format}],
                stepMode: "vertex"
              };
            });
            const colorTargetCount = Math.max(1, (reflections.fragment.colorOutputs ?? []).length);
            const pipeline = await device.createRenderPipelineAsync({
              layout: "auto",
              vertex: {
                module: modules.vertex,
                entryPoint: reflections.vertex.entry,
                buffers: vertexBuffers
              },
              fragment: {
                module: modules.fragment,
                entryPoint: reflections.fragment.entry,
                targets: Array.from({length: colorTargetCount}, () => ({format: "rgba8unorm"}))
              },
              primitive: {topology: "triangle-list"}
            });
            if (!pipeline) throw new Error("WebGPU returned no render pipeline for Triangle Metal shaders.");
            results.push({
              file: file.name, stage: "pipeline",
              vertexBuffers: vertexBuffers.length, colorTargets: colorTargetCount,
              status: "created"
            });

            // Exercise the actual patched SiLike GPU shell protocol, not only the compiler exports.
            const shellLogs = [];
            const shellModule = await import(new URL("./gpu.js", location.href).href);
            const shellGpu = await shellModule.createGpu({log: message => shellLogs.push(String(message))});
            if (!shellGpu) throw new Error("Patched SiLike gpu.js could not create a WebGPU device.");
            const memory = new WebAssembly.Memory({initial: 32, maximum: 32, shared: true});
            const shellBridge = shellGpu.instance(() => memory);
            const requestOffset = 4096, replyOffset = 65536, messageOffset = 86016;
            const replyCapacity = 16384, messageCapacity = 2048;
            async function shellCall(opcode, request) {
              const buffer = memory.buffer;
              new Uint8Array(buffer, requestOffset, request.length).set(request);
              const record = new Uint32Array(buffer, 0, 11);
              record.set([opcode, requestOffset, request.length, replyOffset, replyCapacity, 0, 0,
                messageOffset, messageCapacity, 0, 0]);
              const done = new Int32Array(buffer, 40, 1);
              Atomics.store(done, 0, 0);
              shellBridge.call(0);
              const deadline = Date.now() + 15000;
              while (Atomics.load(done, 0) === 0) {
                if (Date.now() > deadline) throw new Error("SiLike GPU opcode " + opcode + " timed out.");
                await new Promise(resolve => setTimeout(resolve, 2));
              }
              const current = new Uint32Array(memory.buffer, 0, 11);
              if (current[6]) {
                const bytes = new Uint8Array(memory.buffer, messageOffset, messageCapacity);
                const end = bytes.indexOf(0);
                throw new Error("SiLike GPU opcode " + opcode + " failed (" + current[6] + "): "
                  + new TextDecoder().decode(bytes.subarray(0, end < 0 ? bytes.length : end)));
              }
              return new Uint8Array(memory.buffer, replyOffset, current[5]).slice();
            }
            function requestBytes(words, tail = new Uint8Array()) {
              const output = new Uint8Array(words.length * 4 + tail.length);
              const view = new DataView(output.buffer);
              words.forEach((word, index) => view.setUint32(index * 4, word >>> 0, true));
              output.set(tail, words.length * 4);
              return output;
            }
            const defaultReply = await shellCall(2, new Uint8Array());
            const runtimeDevice = new DataView(defaultReply.buffer, defaultReply.byteOffset, defaultReply.byteLength).getUint32(0, true);
            const libraryReply = await shellCall(3, requestBytes([runtimeDevice, binary.length], binary));
            const runtimeLibrary = new DataView(libraryReply.buffer, libraryReply.byteOffset, libraryReply.byteLength).getUint32(0, true);
            if (!runtimeLibrary) throw new Error("SiLike NEW_LIBRARY returned no library handle.");
            async function makeFunction(name, stage) {
              const encoded = new TextEncoder().encode(name);
              const reply = await shellCall(4, requestBytes([runtimeLibrary, encoded.length], encoded));
              const view = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
              const handle = view.getUint32(0, true), actualStage = view.getUint32(4, true);
              if (!handle || actualStage !== stage) {
                throw new Error("SiLike NEW_FUNCTION returned an invalid handle or stage for " + name);
              }
              return handle;
            }
            const runtimeVertex = await makeFunction(vertex.name, 0);
            const runtimeFragment = await makeFunction(fragment.name, 1);
            const formatIds = {
              "float32": 28, "float32x2": 29, "float32x3": 30, "float32x4": 31,
              "sint32": 32, "sint32x2": 33, "sint32x3": 34, "sint32x4": 35,
              "uint32": 36, "uint32x2": 37, "uint32x3": 38, "uint32x4": 39,
              "float16x2": 25, "float16x4": 26
            };
            const runtimeAttributes = [];
            const runtimeLayouts = [];
            for (const [bufferIndex, input] of (reflections.vertex.vertexInputs ?? []).entries()) {
              const scalar = String(input.scalar ?? "");
              const kind = /kind:\\s*(Float|Sint|Uint)\\b/.exec(scalar)?.[1];
              const width = Number(/width:\\s*(\\d+)/.exec(scalar)?.[1]);
              const components = Number(input.components);
              const base = {Float: "float", Sint: "sint", Uint: "uint"}[kind];
              const format = base && ({1: ["uint8", "sint8", "unorm8", "snorm8"],
                2: ["uint16", "sint16", "unorm16", "snorm16", "float16"],
                4: ["float32", "sint32", "uint32"]}[width]?.find(item => item.startsWith(base)));
              const vertexFormat = format && formatIds[components === 1 ? format : format + "x" + components];
              if (!vertexFormat) throw new Error("SiLike opcode probe cannot map vertex input " + JSON.stringify(input));
              runtimeAttributes.push(input.location, vertexFormat, 0, bufferIndex);
              runtimeLayouts.push(bufferIndex, width * components, 1, 1);
            }
            const pipelineWords = [runtimeDevice, runtimeVertex, runtimeFragment, colorTargetCount];
            for (let index = 0; index < 8; index++) pipelineWords.push(index === 0 ? 70 : 0);
            for (let index = 0; index < 8 * 8; index++) pipelineWords.push(0);
            pipelineWords.push(0, 0, 1, runtimeAttributes.length / 4, runtimeLayouts.length / 4);
            pipelineWords.push(...runtimeAttributes, ...runtimeLayouts);
            const runtimePipelineReply = await shellCall(5, requestBytes(pipelineWords));
            const runtimePipelineHandle = new DataView(runtimePipelineReply.buffer, runtimePipelineReply.byteOffset,
              runtimePipelineReply.byteLength).getUint32(0, true);
            const runtimePipeline = shellBridge.table.get(runtimePipelineHandle);
            if (!runtimePipeline || runtimePipeline.kind !== "pipeline") {
              throw new Error("SiLike NEW_RENDER_PIPELINE returned no pipeline handle.");
            }
            const state = {topology: 3, depthStencil: null, cull: 0, winding: 0, bias: [0, 0, 0], clip: false};
            shellGpu.device.pushErrorScope("validation");
            const actualPipeline = shellBridge.pipelineFor(runtimePipeline, state, {});
            const pipelineError = await shellGpu.device.popErrorScope();
            if (pipelineError) throw new Error("Patched SiLike pipelineFor rejected Triangle: " + pipelineError.message);
            if (!actualPipeline) throw new Error("Patched SiLike pipelineFor returned no GPURenderPipeline.");
            const shellMetalLogs = shellLogs.filter(message => message.includes("NEO_DARWIN_GPU Metal function"));
            const vertexLogged = shellMetalLogs.some(message => message.includes("Metal function " + vertex.name + " stage=0"));
            const fragmentLogged = shellMetalLogs.some(message => message.includes("Metal function " + fragment.name + " stage=1"));
            if (!vertexLogged || !fragmentLogged) {
              throw new Error("Patched SiLike NEW_LIBRARY did not compile the required Metal stages: " + JSON.stringify(shellLogs));
            }
            results.push({
              file: file.name, stage: "silike-gpu-opcodes",
              newLibraryHandle: runtimeLibrary, vertexFunctionHandle: runtimeVertex,
              fragmentFunctionHandle: runtimeFragment, renderPipelineHandle: runtimePipelineHandle,
              gpuPipelineCreated: true, vertexFunctionLogged: vertexLogged,
              fragmentFunctionLogged: fragmentLogged, metalFunctionLogs: shellMetalLogs.length,
              status: "created"
            });
            shellBridge.dispose();
            break;
          }
          const compiledStages = results.filter(result => result.stage === "vertex" || result.stage === "fragment");
          const pipelineCreated = results.some(result => result.stage === "pipeline" && result.status === "created");
          if (!foundPair || compiledStages.length !== 2 || !pipelineCreated) {
            throw new Error("Triangle Metal shader stages and WebGPU render pipeline were not all validated: "
              + JSON.stringify({foundPair, compiledStages: compiledStages.length, pipelineCreated, results}));
          }
          return JSON.stringify({ok: true, files: files.length, inputBytes: files.reduce((sum, file) => sum + file.bytes, 0), shaders: results});
        })()`, true);
        const metalProbe = metalProbeRaw ? JSON.parse(metalProbeRaw) : null;
        if (!metalProbe?.ok || metalProbe.shaders?.filter(result => result.stage === "vertex" || result.stage === "fragment").length !== 2
            || !metalProbe.shaders?.some(result => result.stage === "pipeline" && result.status === "created")
            || !metalProbe.shaders?.some(result => result.stage === "silike-gpu-opcodes" && result.gpuPipelineCreated === true)) {
          throw new Error("SiLike Metal GPU opcode / WebGPU pipeline probe failed: " + JSON.stringify(metalProbe));
        }
        console.log("METAL AIR SILIKE GPU OPCODES AND RENDER PIPELINE PASSED", JSON.stringify(metalProbe));
      }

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

        // Seed an abandoned session (>30 days idle) so the next IPA runtime startup
        // proves automatic expiry cleanup without touching active or shared storage.
        const expiredSessionId = upload.id === "e".repeat(32) ? "d".repeat(32) : "e".repeat(32);
        const seedExpiredSession = `(async () => {
          const root = await navigator.storage.getDirectory();
          const directory = await root.getDirectoryHandle("runeverything-silike-${expiredSessionId}", {create: true});
          await directory.getFileHandle("expired-session-sentinel", {create: true});
          const lastUsed = Date.now() - 31 * 24 * 60 * 60 * 1000;
          localStorage.setItem("runeverything.silike." + ${JSON.stringify(expiredSessionId)} + ".lastUsed", String(lastUsed));
          localStorage.setItem("runeverything.silike." + ${JSON.stringify(expiredSessionId)} + ".stateRev", "7");
          localStorage.setItem("silike-home-order-" + ${JSON.stringify(expiredSessionId)}, "{}");
          localStorage.setItem("silike.samples." + ${JSON.stringify(expiredSessionId)}, "1");
          return JSON.stringify({sessionId: ${JSON.stringify(expiredSessionId)}, lastUsed});
        })()`;
        const seededExpiredRaw = await evaluate(seedExpiredSession, true);
        const seededExpired = seededExpiredRaw ? JSON.parse(seededExpiredRaw) : null;
        if (!seededExpired?.sessionId) throw new Error("Could not seed expired IPA session for the E2E test.");
        console.log("IPA EXPIRED SESSION SEEDED", JSON.stringify(seededExpired));

        // Bind guest storage to this one-time upload. Disable bundled sample auto-installs
        // so this E2E can prove the externally uploaded IPA is the only installed app.
        const transferUrl = new URL("/ios-runtime/?present=readback&timing=1", apiBase);
        transferUrl.searchParams.set("session", upload.id);
        transferUrl.hash = new URLSearchParams({
          ipa: upload.id, token: upload.upload_token, name: upload.filename
        }).toString();
        await send("Page.navigate", {url: transferUrl.toString()});

        const expectedBundle = options["external-ipa-bundle"] || upload.metadata?.["Bundle Identifier"] || "";
        if (!expectedBundle) throw new Error("External IPA test requires a bundle identifier.");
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
              launcherReady: !!launcher && !launcher.hidden,
              installedApps: [...document.querySelectorAll("#installed .app[data-bundle]")].map(node => ({
                bundle: node.getAttribute("data-bundle"),
                name: node.querySelector(".app-name")?.textContent || ""
              })),
              statusFound: !!document.querySelector("#status"),
              status: document.querySelector("#status")?.textContent || "",
              sessionId: globalThis.__runeverythingSession || "",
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
            || transferState.sessionId !== upload.id
            || !/App installed\.?/i.test(transferState.status || "")) {
          throw new Error("External IPA did not demonstrably reach SiLike's installer input: " + JSON.stringify({
            transferState, expectedDownloadUrl, transferResponse,
            expectedInput: {fileName: upload.filename, fileSize: upload.size}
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
          installedApp, installerInputEvent: inputEvent,
          inputClearedBySiLike: transferState.inputCleared,
          status: transferState.status, isolated: transferState.isolated,
          sessionId: transferState.sessionId, replayStatus: replay.status
        }));

        const inspectSessionStorage = async sessionId => {
          const expression = `(async () => {
            const session = ${JSON.stringify(sessionId)};
            const root = await navigator.storage.getDirectory();
            const directoryName = "runeverything-silike-" + session;
            let directory = null;
            try { directory = await root.getDirectoryHandle(directoryName, {create: false}); }
            catch (error) { if (error.name !== "NotFoundError") throw error; }
            if (!directory) return JSON.stringify({
              sessionId: session, directoryName, directoryPresent: false, stateBytes: 0, bundleNames: []
            });
            let stateBytes = 0;
            try {
              stateBytes = (await (await directory.getFileHandle("state-v1", {create: false})).getFile()).size;
            } catch (error) { if (error.name !== "NotFoundError") throw error; }
            const bundleNames = [];
            try {
              const bundles = await directory.getDirectoryHandle("bundles", {create: false});
              for await (const name of bundles.keys()) if (name.endsWith(".pack")) bundleNames.push(name);
            } catch (error) { if (error.name !== "NotFoundError") throw error; }
            return JSON.stringify({sessionId: session, directoryName, directoryPresent: true, stateBytes, bundleNames});
          })()`;
          const raw = await evaluate(expression, true);
          return raw ? JSON.parse(raw) : null;
        };

        const firstSessionStorage = await inspectSessionStorage(upload.id);
        if (!firstSessionStorage?.directoryPresent || firstSessionStorage.stateBytes <= 0
            || firstSessionStorage.bundleNames.length === 0) {
          throw new Error("Installed IPA was not persisted in its upload-specific OPFS directory: "
            + JSON.stringify(firstSessionStorage));
        }
        console.log("IPA SESSION STORAGE PASSED", JSON.stringify(firstSessionStorage));

        const otherSessionId = upload.id === "f".repeat(32) ? "e".repeat(32) : "f".repeat(32);
        const otherSessionUrl = new URL("/ios-runtime/?present=readback&timing=1", apiBase);
        otherSessionUrl.searchParams.set("session", otherSessionId);
        await send("Page.navigate", {url: otherSessionUrl.toString()});
        const waitForHome = async expectedSession => {
          const deadline = Date.now() + 90000;
          let latest = null;
          while (Date.now() < deadline) {
            await delay(500);
            const raw = await evaluate(expression);
            latest = raw ? JSON.parse(raw) : null;
            if (latest?.retryVisible) throw new Error("SiLike session preparation failed: " + JSON.stringify(latest));
            const sessionRaw = await evaluate("JSON.stringify(globalThis.__runeverythingSession || '')");
            const activeSession = sessionRaw ? JSON.parse(sessionRaw) : "";
            if (latest?.launcherVisible && latest.imageStorageProbe?.ok && latest.wasmProbe?.ok
                && activeSession === expectedSession) return latest;
          }
          throw new Error("Timed out waiting for isolated SiLike session " + expectedSession + ": " + JSON.stringify(latest));
        };
        const secondSessionHome = await waitForHome(otherSessionId);
        const expiredSessionProbe = `(async () => {
          const root = await navigator.storage.getDirectory();
          let directoryPresent = false;
          try {
            await root.getDirectoryHandle("runeverything-silike-" + ${JSON.stringify(expiredSessionId)}, {create: false});
            directoryPresent = true;
          } catch (error) { if (error.name !== "NotFoundError") throw error; }
          const keys = [
            "runeverything.silike." + ${JSON.stringify(expiredSessionId)} + ".lastUsed",
            "runeverything.silike." + ${JSON.stringify(expiredSessionId)} + ".stateRev",
            "silike-home-order-" + ${JSON.stringify(expiredSessionId)},
            "silike.samples." + ${JSON.stringify(expiredSessionId)}
          ];
          return JSON.stringify({directoryPresent, remainingKeys: keys.filter(key => localStorage.getItem(key) !== null)});
        })()`;
        const expiredSessionRaw = await evaluate(expiredSessionProbe, true);
        const expiredSessionResult = expiredSessionRaw ? JSON.parse(expiredSessionRaw) : null;
        if (!expiredSessionResult || expiredSessionResult.directoryPresent || expiredSessionResult.remainingKeys.length) {
          throw new Error("An abandoned IPA session older than 30 days was not automatically removed: "
            + JSON.stringify(expiredSessionResult));
        }
        console.log("IPA EXPIRED SESSION CLEANUP PASSED", JSON.stringify(expiredSessionResult));
        const secondSessionStorage = await inspectSessionStorage(otherSessionId);
        const secondSessionApps = secondSessionHome.apps.filter(app => app.bundle);
        if (secondSessionApps.length !== 0 || !secondSessionStorage?.directoryPresent
            || secondSessionStorage.stateBytes !== 0 || secondSessionStorage.bundleNames.length !== 0) {
          throw new Error("A new IPA session inherited guest state from another upload: " + JSON.stringify({
            secondSessionApps, secondSessionStorage
          }));
        }
        console.log("IPA SESSION ISOLATION PASSED", JSON.stringify({
          firstSession: firstSessionStorage, secondSession: secondSessionStorage,
          secondSessionApps
        }));

        const originalSessionUrl = new URL(transferUrl);
        originalSessionUrl.hash = "";
        await send("Page.navigate", {url: originalSessionUrl.toString()});
        const restoredSessionHome = await waitForHome(upload.id);
        const restoredSessionApps = restoredSessionHome.apps.filter(app => app.bundle);
        if (!restoredSessionApps.some(app => app.bundle === expectedBundle)) {
          throw new Error("Installed app did not persist when returning to its own IPA session: "
            + JSON.stringify(restoredSessionHome.apps));
        }
        console.log("IPA SESSION RESTORE PASSED", JSON.stringify({
          sessionId: upload.id, installedApps: restoredSessionApps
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

        // Arm the probe inserted into SiLike's own ES module scope. Runtime.evaluate
        // cannot see module-private lexical bindings such as active/pending.
        const touchHookRaw = await evaluate(`JSON.stringify({
          enabled: (self.__runeverythingTouchProbeEnabled = true),
          instrumentation: self.__runeverythingTouchProbe || null
        })`);
        const touchHook = touchHookRaw ? JSON.parse(touchHookRaw) : null;
        if (!touchHook?.enabled || touchInstrumentation.status !== "patched") {
          throw new Error("SiLike guest touch instrumentation was not installed: " + JSON.stringify({
            touchHook, touchInstrumentation
          }));
        }
        let installedProbe = null;
        const hookDeadline = Date.now() + 5000;
        while (Date.now() < hookDeadline) {
          const rawProbe = await evaluate("JSON.stringify(self.__runeverythingTouchProbe || null)");
          installedProbe = rawProbe ? JSON.parse(rawProbe) : null;
          if (installedProbe?.installed) break;
          await delay(100);
        }
        if (!installedProbe?.installed) {
          throw new Error("SiLike paint loop did not install the guest touch probe: " + JSON.stringify(touchInstrumentation));
        }

        // Exercise SiLike's actual canvas pointer listeners with Chrome input events.
        const pointerProbeRaw = await evaluate(`JSON.stringify((() => {
          const canvas = [document.querySelector("#screen"), document.querySelector("#gpu-screen")]
            .find(node => node && !node.hidden);
          if (!canvas) return {ok: false, reason: "no-visible-app-canvas"};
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
        let touchState = null;
        const touchDeadline = Date.now() + 5000;
        while (Date.now() < touchDeadline) {
          const touchStateRaw = await evaluate("JSON.stringify(self.__runeverythingTouchProbe || null)");
          touchState = touchStateRaw ? JSON.parse(touchStateRaw) : null;
          const acceptedTypes = new Set((touchState?.calls || [])
            .filter(call => call.accepted).map(call => call.type));
          if (touchState && touchState.pending === touchState.initialPending
              && acceptedTypes.has(1) && acceptedTypes.has(3)) break;
          await delay(100);
        }
        const acceptedTouchTypes = new Set((touchState?.calls || [])
          .filter(call => call.accepted).map(call => call.type));
        if (!touchState || touchState.pending !== touchState.initialPending
            || !acceptedTouchTypes.has(1) || !acceptedTouchTypes.has(3)) {
          throw new Error("Pointer events reached the canvas but were not both consumed by SiLike's guest WASM queue: "
            + JSON.stringify({touchState, requiredTypes: [1, 3]}));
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
        console.log("SILIKE IPA GUEST INPUT PASSED", JSON.stringify({
          pointerProbe, pointerEvents, guestTouchQueue: touchState, postInput
        }));
        console.log("SILIKE SAMPLE IPA RENDER PASSED", JSON.stringify({
          sample: renderedSample,
          launchState: renderedState,
          attempts,
        }));

        const cleanupSessionIdRaw = await evaluate("JSON.stringify(new URL(location.href).searchParams.get('session') || '')");
        const cleanupSessionId = cleanupSessionIdRaw ? JSON.parse(cleanupSessionIdRaw) : "";
        if (!/^[a-f0-9]{32}$/.test(cleanupSessionId)) {
          throw new Error("The restored IPA runtime does not expose its session id for cleanup verification.");
        }
        const clearButtonClicked = await evaluate(`(() => {
          const button = document.querySelector('#device [aria-label="Clear this IPA session"]');
          if (!button || button.disabled) return false;
          button.click();
          return true;
        })()`);
        if (!clearButtonClicked) throw new Error("The active IPA session did not expose its clear-session control.");

        let cleanupState = null;
        const cleanupDeadline = Date.now() + 90000;
        while (Date.now() < cleanupDeadline) {
          await delay(500);
          const raw = await evaluate(`JSON.stringify((() => ({
            sessionId: globalThis.__runeverythingSession || "",
            launcherVisible: !!document.querySelector("#launcher") && !document.querySelector("#launcher").hidden,
            apps: [...document.querySelectorAll("#installed .app[data-bundle]")].map(node => ({
              bundle: node.getAttribute("data-bundle"),
              name: node.querySelector(".app-name")?.textContent || ""
            })),
            imageStorageProbe: self.__silikeImageStorageProbe || null,
            wasmProbe: self.__silikeWasmProbe || null,
            retryVisible: !!document.querySelector("#prepare-retry") && !document.querySelector("#prepare-retry").hidden
          }))())`);
          try { cleanupState = raw ? JSON.parse(raw) : null; } catch { cleanupState = null; }
          if (cleanupState?.retryVisible) throw new Error("SiLike could not restart after clearing its IPA session: "
            + JSON.stringify(cleanupState));
          if (cleanupState?.sessionId === cleanupSessionId && cleanupState.launcherVisible
              && cleanupState.imageStorageProbe?.ok && cleanupState.wasmProbe?.ok
              && cleanupState.apps.length === 0) break;
        }
        if (!cleanupState || cleanupState.sessionId !== cleanupSessionId || !cleanupState.launcherVisible
            || !cleanupState.imageStorageProbe?.ok || !cleanupState.wasmProbe?.ok
            || cleanupState.apps.length !== 0) {
          throw new Error("The IPA session did not return as a clean Home after data removal: "
            + JSON.stringify(cleanupState));
        }

        const cleanupStorageExpression = `(async () => {
          const session = ${JSON.stringify(cleanupSessionId)};
          const root = await navigator.storage.getDirectory();
          const directoryName = "runeverything-silike-" + session;
          let directory = null;
          try { directory = await root.getDirectoryHandle(directoryName, {create: false}); }
          catch (error) { if (error.name !== "NotFoundError") throw error; }
          let stateBytes = 0;
          const bundleNames = [];
          if (directory) {
            try {
              stateBytes = (await (await directory.getFileHandle("state-v1", {create: false})).getFile()).size;
            } catch (error) { if (error.name !== "NotFoundError") throw error; }
            try {
              const bundles = await directory.getDirectoryHandle("bundles", {create: false});
              for await (const name of bundles.keys()) if (name.endsWith(".pack")) bundleNames.push(name);
            } catch (error) { if (error.name !== "NotFoundError") throw error; }
          }
          const homeOrderKey = "silike-home-order-" + session;
          const orderValue = localStorage.getItem(homeOrderKey);
          let homeOrderIsDefault = orderValue === null;
          if (orderValue !== null) {
            try {
              const order = JSON.parse(orderValue);
              homeOrderIsDefault = Array.isArray(order.grid) && order.grid.length === 0
                && Array.isArray(order.dock) && order.dock.length === 1
                && order.dock[0] === "app.twoyi.silike.install";
            } catch {}
          }
          const lastUsedKey = "runeverything.silike." + session + ".lastUsed";
          const lastUsed = Number(localStorage.getItem(lastUsedKey) || 0);
          const lastUsedIsRecent = Number.isFinite(lastUsed) && lastUsed > 0
            && Date.now() - lastUsed < 120000;
          const keys = [
            "runeverything.silike." + session + ".stateRev",
            "silike.samples." + session
          ];
          const remainingKeys = keys.filter(key => localStorage.getItem(key) !== null);
          if (!homeOrderIsDefault) remainingKeys.push(homeOrderKey);
          if (!lastUsedIsRecent) remainingKeys.push(lastUsedKey);
          return JSON.stringify({
            directoryPresent: !!directory, stateBytes, bundleNames, remainingKeys,
            homeOrderIsDefault, lastUsedIsRecent
          });
        })()`;
        const cleanupStorageRaw = await evaluate(cleanupStorageExpression, true);
        const cleanedStorage = cleanupStorageRaw ? JSON.parse(cleanupStorageRaw) : null;
        if (!cleanedStorage || cleanedStorage.stateBytes !== 0 || cleanedStorage.bundleNames.length !== 0
            || cleanedStorage.remainingKeys.length !== 0) {
          throw new Error("IPA session cleanup left guest files or localStorage keys behind: "
            + JSON.stringify(cleanedStorage));
        }
        console.log("IPA SESSION CLEANUP PASSED", JSON.stringify({
          sessionId: cleanupSessionId, cleanedStorage, sharedImageStillAvailable: cleanupState.imageStorageProbe.ok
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
