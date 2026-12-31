#!/usr/bin/env node
// Verify the published GitHub Pages -> local IPA API permission and connection flow.
// Uses the browser's built-in CDP endpoint and Node 22 WebSocket; no npm dependencies.

const options = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, args) => {
  if (value.startsWith("--")) pairs.push([value.slice(2), args[index + 1] ?? ""]);
  return pairs;
}, []));
const pageUrl = options.url || "https://ftrevino739-ctrl.github.io/RunEverything/";
const cdpPort = Number(options.cdp || 9333);
const apiUrl = String(options["api-url"] || "http://127.0.0.1:8000").replace(/\/+$/, "");
const timeoutMs = Math.max(10, Math.min(120, Number(options.timeout || 45))) * 1000;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  const listeners = new Set();
  let nextId = 0;
  const opened = new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, {once: true});
    socket.addEventListener("error", reject, {once: true});
  });
  socket.addEventListener("message", event => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.id && pending.has(message.id)) {
      const request = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result || {});
      return;
    }
    for (const listener of listeners) listener(message);
  });
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, {resolve, reject});
      socket.send(JSON.stringify({id, method, params}));
    });
  }
  return {
    opened,
    send,
    onEvent(listener) { listeners.add(listener); },
    close() { socket.close(); },
  };
}

async function waitFor(read, predicate, label, timeout = timeoutMs) {
  const deadline = Date.now() + timeout;
  let lastValue = null;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      lastValue = await read();
      if (predicate(lastValue)) return lastValue;
    } catch (error) {
      lastError = error;
    }
    await delay(200);
  }
  throw new Error("Timed out waiting for " + label + ": " + JSON.stringify(lastValue) + " " + (lastError || ""));
}

let browser = null;
let page = null;
let targetId = "";
try {
  const version = await (await fetch("http://127.0.0.1:" + cdpPort + "/json/version")).json();
  if (!version.webSocketDebuggerUrl) throw new Error("Edge DevTools did not expose a browser WebSocket.");
  browser = connect(version.webSocketDebuggerUrl);
  await browser.opened;
  await browser.send("Browser.resetPermissions");

  const created = await browser.send("Target.createTarget", {url: "about:blank"});
  targetId = created.targetId;
  const target = await waitFor(async () => {
    const targets = await (await fetch("http://127.0.0.1:" + cdpPort + "/json/list")).json();
    return targets.find(item => item.id === targetId && item.type === "page");
  }, Boolean, "new GitHub Pages tab");
  page = connect(target.webSocketDebuggerUrl);
  await page.opened;

  const requestedLocalUrls = [];
  page.onEvent(message => {
    if (message.method === "Network.requestWillBeSent") {
      const url = message.params.request?.url || "";
      if (url.startsWith(apiUrl)) requestedLocalUrls.push(url);
    }
  });
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Network.enable");
  await page.send("Input.enable");
  async function evaluate(expression, awaitPromise = false) {
    const result = await page.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "Page evaluation failed");
    }
    return result.result?.value;
  }
  async function state() {
    const raw = await evaluate("JSON.stringify({"
      + "ready: document.readyState,"
      + "origin: location.origin,"
      + "dialogOpen: !!document.querySelector('#execute-dialog')?.open,"
      + "connectVisible: !!document.querySelector('#connect-local-ipa') && !document.querySelector('#connect-local-ipa').hidden,"
      + "connectDisabled: !!document.querySelector('#connect-local-ipa')?.disabled,"
      + "fileDisabled: !!document.querySelector('#file')?.disabled,"
      + "connectionState: document.querySelector('#connection-state')?.dataset.state || '',"
      + "connectionText: document.querySelector('#connection-state span')?.textContent || '',"
      + "status: document.querySelector('#status')?.textContent || ''"
      + "})");
    return raw ? JSON.parse(raw) : null;
  }

  await page.send("Page.navigate", {url: pageUrl});
  const initial = await waitFor(
    state,
    value => value?.ready === "complete" && value.origin === new URL(pageUrl).origin,
    "GitHub Pages document",
  );

  const permission = await evaluate(
    '(async () => (await navigator.permissions.query({name: "loopback-network"})).state)()',
    true,
  );
  if (permission !== "prompt") {
    throw new Error("Expected a clean loopback permission prompt state, received " + permission + ".");
  }

  // Execute is inside the desktop dialog. Opening it does not contact localhost.
  await evaluate("document.querySelector('#execute-shortcut')?.click()");
  const waiting = await waitFor(state, value => value?.dialogOpen && value.connectVisible, "explicit local connection button");
  if (!waiting.fileDisabled) {
    throw new Error("IPA file picker became enabled before the local API was connected.");
  }
  if (requestedLocalUrls.length !== 0) {
    throw new Error("GitHub Pages contacted localhost before the explicit connection button: " + requestedLocalUrls.join(", "));
  }
  console.log("PAGES LOOPBACK PROMPT STATE PASSED", JSON.stringify({
    initial, permission, waiting, localRequestsBeforeGesture: requestedLocalUrls.length,
  }));

  // Grant the exact loopback permission through CDP, then use trusted mouse events
  // on the visible button. The web app still has to initiate its first fetch from
  // the button's user-gesture event handler.
  await browser.send("Browser.grantPermissions", {
    origin: new URL(pageUrl).origin,
    permissions: ["loopbackNetwork"],
  });
  const granted = await evaluate(
    '(async () => (await navigator.permissions.query({name: "loopback-network"})).state)()',
    true,
  );
  if (granted !== "granted") throw new Error("CDP did not grant loopback-network: " + granted);

  const rectangleRaw = await evaluate("JSON.stringify((() => {"
    + "const button = document.querySelector('#connect-local-ipa');"
    + "if (!button || button.hidden || button.disabled) return null;"
    + "const rect = button.getBoundingClientRect();"
    + "return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, width: rect.width, height: rect.height};"
    + "})())");
  const rectangle = rectangleRaw ? JSON.parse(rectangleRaw) : null;
  if (!rectangle || rectangle.width <= 0 || rectangle.height <= 0) {
    throw new Error("The Conectar API local control is not visible and clickable.");
  }
  await page.send("Input.dispatchMouseEvent", {
    type: "mouseMoved", x: rectangle.x, y: rectangle.y,
  });
  await page.send("Input.dispatchMouseEvent", {
    type: "mousePressed", x: rectangle.x, y: rectangle.y, button: "left", clickCount: 1,
  });
  await page.send("Input.dispatchMouseEvent", {
    type: "mouseReleased", x: rectangle.x, y: rectangle.y, button: "left", clickCount: 1,
  });

  const connected = await waitFor(
    state,
    value => value?.connectionState === "online"
      && value.connectionText.includes("API IPA local conectada")
      && !value.fileDisabled,
    "local IPA API connection",
  );
  const healthRequests = requestedLocalUrls.filter(url => url === apiUrl + "/api/health");
  if (healthRequests.length !== 1) {
    throw new Error("Expected exactly one local health request after the button gesture, saw " + healthRequests.length + ".");
  }
  console.log("PAGES LOOPBACK API CONNECTION PASSED", JSON.stringify({
    permission: granted,
    connected,
    localRequests: requestedLocalUrls,
  }));

  // Selecting a different package format must not reuse the IPA loopback fallback.
  await evaluate("(() => {"
    + "const select = document.querySelector('#file-type');"
    + "select.value = 'apk';"
    + "select.dispatchEvent(new Event('change', {bubbles: true}));"
    + "})()");
  const otherFormat = await waitFor(
    state,
    value => value?.connectionState === "offline" && value.fileDisabled,
    "loopback disabled for non-IPA format",
  );
  await delay(500);
  if (requestedLocalUrls.length !== 1) {
    throw new Error("The local IPA API fallback was reused after changing to APK: " + requestedLocalUrls.join(", "));
  }
  console.log("PAGES IPA-ONLY FALLBACK PASSED", JSON.stringify({
    otherFormat, localRequestCount: requestedLocalUrls.length,
  }));
} finally {
  if (page) page.close();
  if (browser && targetId) {
    try { await browser.send("Target.closeTarget", {targetId}); } catch {}
  }
  if (browser) browser.close();
}
