const assert = require("node:assert/strict");
const { test } = require("node:test");
const vm = require("node:vm");
const { File } = require("node:buffer");

const BRIDGE_SOURCE = require("node:fs").readFileSync(
  require("node:path").join(__dirname, "../../backend/app/ios_runtime_bridge.js"),
  "utf8",
);

async function waitForStatus(state, expected) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (state.status.includes(expected)) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("Timed out waiting for bridge status: " + state.status);
}

function createBrowser({
  hash, isolated = true, fetchImpl, beforeFetch, runtimeReady = true, initialStorage = {},
} = {}) {
  const storage = new Map(Object.entries(initialStorage));
  const pageListeners = new Map();
  class FakeStorage {
    getItem(key) { return storage.has(String(key)) ? storage.get(String(key)) : null; }
    setItem(key, value) { storage.set(String(key), String(value)); }
    removeItem(key) { storage.delete(String(key)); }
  }
  const localStorage = new FakeStorage();
  const state = {
    hash: hash ?? "#ipa=" + "a".repeat(32) + "&token=" + "t".repeat(40) + "&name=demo.ipa",
    historyCalls: [],
    fetchCalls: [],
    status: "",
    dispatched: [],
    dispatchDisabledStates: [],
    files: [],
    storageValue: key => localStorage.getItem(key),
    dispatchPagehide: () => {
      for (const listener of pageListeners.get("pagehide") || []) listener();
    },
  };
  const launcher = { hidden: !runtimeReady };
  const retry = { hidden: true };
  class FakeHTMLInputElement {
    constructor() { this.disabled = !runtimeReady; }
    set files(value) { state.files = Array.from(value); }
    get files() { return state.files; }
    dispatchEvent(event) {
      state.dispatched.push(event.type);
      state.dispatchDisabledStates.push(this.disabled);
      // SiLike accepts synchronously, then re-enables the picker when installation finishes.
      if (event.type === "change") {
        this.disabled = true;
        setTimeout(() => { this.disabled = false; }, 30);
      }
    }
  }
  const input = new FakeHTMLInputElement();
  const document = {
    title: "SiLike",
    readyState: "complete",
    querySelector(selector) {
      if (selector === "#status") return { set textContent(value) { state.status = value; } };
      if (selector === "#ipa") return input;
      if (selector === "#launcher") return launcher;
      if (selector === "#prepare-retry") return retry;
      return null;
    },
  };
  const context = {
    location: { hash: state.hash, pathname: "/ios-runtime/", search: "" },
    history: { replaceState(...args) { state.historyCalls.push(args); } },
    document,
    HTMLInputElement: FakeHTMLInputElement,
    Storage: FakeStorage,
    self: { crossOriginIsolated: isolated, SharedArrayBuffer },
    localStorage,
    localStorage: {
      getItem(key) { return storage.has(key) ? storage.get(key) : null; },
      setItem(key, value) { storage.set(String(key), String(value)); },
      removeItem(key) { storage.delete(key); },
    },
    addEventListener(type, listener) {
      const listeners = pageListeners.get(type) || [];
      listeners.push(listener);
      pageListeners.set(type, listeners);
    },
    URLSearchParams,
    encodeURIComponent,
    File,
    Blob,
    Event,
    setTimeout,
    DataTransfer: class {
      constructor() {
        this._files = [];
        this.items = { add: file => this._files.push(file) };
      }
      get files() { return this._files; }
    },
    fetch: async (...args) => {
      state.fetchCalls.push(args);
      if (beforeFetch) await beforeFetch(state, ...args);
      if (!fetchImpl) return new Response(new Blob(["ipa-binary"]));
      return fetchImpl(...args);
    },
  };
  state.setRuntimeBusy = () => { input.disabled = true; launcher.hidden = false; };
  state.setRuntimeReady = () => { input.disabled = false; launcher.hidden = false; };
  state.inputDisabled = () => input.disabled;
  vm.runInNewContext(BRIDGE_SOURCE, context, { filename: "ios_runtime_bridge.js" });
  return state;
}

test("IPA bridge removes the one-time token from history before transferring the IPA", async () => {
  const state = createBrowser();
  await waitForStatus(state, "transferred");

  assert.equal(state.historyCalls.length, 1);
  assert.deepEqual(state.historyCalls[0].slice(2), ["/ios-runtime/"]);
  assert.equal(state.fetchCalls.length, 1);
  const [url, options] = state.fetchCalls[0];
  assert.equal(url, "/api/files/" + "a".repeat(32) + "/ipa");
  assert.equal(options.method, "GET");
  assert.equal(options.headers.Authorization, "Bearer " + "t".repeat(40));
  assert.equal(options.cache, "no-store");
  assert.equal(options.credentials, "same-origin");
  assert.equal(state.files.length, 1);
  assert.equal(state.files[0].name, "demo.ipa");
  assert.equal(state.files[0].size, 10);
  assert.deepEqual(state.dispatched, ["change"]);
  assert.equal(state.status, "RunEverything: IPA transferred. SiLike is processing the installation.");
});


test("IPA bridge waits for SiLike system preparation before consuming the one-time token", async () => {
  const state = createBrowser({ runtimeReady: false });
  await new Promise(resolve => setTimeout(resolve, 40));

  assert.equal(state.fetchCalls.length, 0);
  assert.equal(state.files.length, 0);
  assert.match(state.status, /waiting for SiLike/);

  state.setRuntimeReady();
  await waitForStatus(state, "transferred");
  assert.equal(state.fetchCalls.length, 1);
  assert.equal(state.files.length, 1);
  assert.deepEqual(state.dispatched, ["change"]);
});

test("IPA bridge rechecks installer readiness after downloading the IPA", async () => {
  const state = createBrowser({
    beforeFetch: async current => {
      // Model SiLike starting its bundled-sample install while the IPA bytes are in transit.
      current.setRuntimeBusy();
      setTimeout(current.setRuntimeReady, 60);
    },
  });
  await waitForStatus(state, "transferred");

  assert.equal(state.fetchCalls.length, 1);
  assert.equal(state.dispatched.length, 1);
  assert.deepEqual(state.dispatchDisabledStates, [false]);
  assert.equal(state.inputDisabled(), true);
  assert.equal(state.files.length, 1);
  assert.equal(state.files[0].name, "demo.ipa");
});

test("IPA bridge holds the first-visit sample guard until the external install completes", async () => {
  const state = createBrowser();
  assert.equal(state.storageValue("silike.samples"), "1");
  await waitForStatus(state, "transferred");
  for (let attempt = 0; attempt < 100 && state.storageValue("silike.samples") !== null; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  assert.deepEqual(state.dispatched, ["change"]);
  assert.equal(state.storageValue("silike.samples"), null);
  assert.equal(state.inputDisabled(), false);
});

test("IPA bridge refuses to transfer when cross-origin isolation is unavailable", async () => {
  const state = createBrowser({ isolated: false });
  await waitForStatus(state, "SharedArrayBuffer");

  assert.equal(state.fetchCalls.length, 0);
  assert.equal(state.files.length, 0);
  assert.match(state.status, /SharedArrayBuffer/);
});

test("IPA bridge rejects expired one-time capabilities without populating the installer", async () => {
  const state = createBrowser({
    fetchImpl: async () => new Response(JSON.stringify({ detail: "expired" }), { status: 401 }),
  });
  await waitForStatus(state, "expired");

  assert.equal(state.fetchCalls.length, 1);
  assert.equal(state.files.length, 0);
  assert.match(state.status, /expired/);
});

test("IPA bridge rejects malformed capability fragments before making a request", async () => {
  const state = createBrowser({ hash: "#ipa=invalid&token=short" });
  await waitForStatus(state, "invalid or expired");

  assert.equal(state.fetchCalls.length, 0);
  assert.equal(state.files.length, 0);
  assert.match(state.status, /invalid or expired/);
});


test("IPA bridge streams transfer progress and checks the declared byte count", async () => {
  const state = createBrowser({
    fetchImpl: async () => new Response(new Uint8Array([1, 2, 3, 4]), {
      headers: { "content-length": "4" },
    }),
  });
  await waitForStatus(state, "transferred");
  assert.equal(state.files.length, 1);
  assert.equal(state.files[0].size, 4);
  assert.equal(state.status, "RunEverything: IPA transferred. SiLike is processing the installation.");
});

test("IPA bridge rejects an oversized response before reading its body", async () => {
  let bodyRead = false;
  const state = createBrowser({
    fetchImpl: async () => ({
      ok: true,
      headers: { get: name => name === "content-length" ? String(512 * 1024 * 1024 + 1) : null },
      body: { getReader() { bodyRead = true; throw new Error("body must not be read"); } },
    }),
  });
  await waitForStatus(state, "512 MB");
  assert.equal(bodyRead, false);
  assert.equal(state.files.length, 0);
  assert.match(state.status, /512 MB local transfer limit/);
});
