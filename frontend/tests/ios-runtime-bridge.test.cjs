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
  hash, search = "", isolated = true, fetchImpl, runtimeReady = true, activeApp = false,
  confirmClear = true, existingSessionDirectories = [], localStorageSeed = {},
} = {}) {
  const state = {
    hash: hash ?? "#ipa=" + "a".repeat(32) + "&token=" + "t".repeat(40) + "&name=demo.ipa",
    search,
    historyCalls: [],
    fetchCalls: [],
    status: "",
    dispatched: [],
    files: [],
    removedEntries: [],
    removedLocalStorage: [],
    reloads: 0,
    confirmations: [],
    clearButton: null,
    clearHandler: null,
    leaveClicks: 0,
    existingSessionDirectories,
    localStorageValues: new Map(Object.entries(localStorageSeed)),
  };
  const launcher = { hidden: !runtimeReady };
  const retry = { hidden: true };
  const leave = {
    hidden: !activeApp,
    disabled: false,
    click() {
      state.leaveClicks += 1;
      this.disabled = true;
      setTimeout(() => {
        this.hidden = true;
        input.disabled = false;
        launcher.hidden = false;
      }, 10);
    },
  };
  const device = {
    append(button) { state.clearButton = button; },
  };
  class FakeHTMLInputElement {
    constructor() { this.disabled = !runtimeReady; }
    set files(value) { state.files = Array.from(value); }
    get files() { return state.files; }
    dispatchEvent(event) { state.dispatched.push(event.type); }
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
      if (selector === "#leave") return leave;
      if (selector === "#device") return device;
      return null;
    },
    createElement(tag) {
      assert.equal(tag, "button");
      return {
        style: {},
        disabled: false,
        attributes: {},
        setAttribute(name, value) { this.attributes[name] = value; },
        addEventListener(event, handler) {
          if (event === "click") state.clearHandler = handler;
        },
      };
    },
  };
  const context = {
    location: { hash: state.hash, pathname: "/ios-runtime/", search: state.search },
    history: { replaceState(...args) { state.historyCalls.push(args); } },
    document,
    window: {
      confirm(message) {
        state.confirmations.push(message);
        return confirmClear;
      },
      location: { reload() { state.reloads += 1; } },
    },
    navigator: {
      storage: {
        async getDirectory() {
          return {
            async *entries() {
              for (const name of state.existingSessionDirectories) yield [name, {name}];
            },
            async removeEntry(...args) {
              state.removedEntries.push(args);
              state.existingSessionDirectories = state.existingSessionDirectories.filter(name => name !== args[0]);
            },
          };
        },
      },
    },
    localStorage: {
      getItem(key) { return state.localStorageValues.has(key) ? state.localStorageValues.get(key) : null; },
      setItem(key, value) { state.localStorageValues.set(key, String(value)); },
      removeItem(key) {
        state.removedLocalStorage.push(key);
        state.localStorageValues.delete(key);
      },
    },
    setInterval() { return 1; },
    HTMLInputElement: FakeHTMLInputElement,
    self: { crossOriginIsolated: isolated, SharedArrayBuffer },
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
      if (!fetchImpl) return new Response(new Blob(["ipa-binary"]));
      return fetchImpl(...args);
    },
  };
  state.setRuntimeReady = () => { input.disabled = false; launcher.hidden = false; };
  state.clearSession = () => state.clearHandler?.();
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

test("session clear removes only upload-scoped guest data and retains shared SiLike assets", async () => {
  const sessionId = "b".repeat(32);
  const state = createBrowser({hash: "", search: "?session=" + sessionId});

  assert.ok(state.clearButton);
  assert.equal(state.clearButton.title, "Clear this IPA session");
  await state.clearSession();

  assert.equal(state.reloads, 1);
  assert.equal(state.removedEntries.length, 1);
  assert.equal(state.removedEntries[0][0], "runeverything-silike-" + sessionId);
  assert.equal(state.removedEntries[0][1].recursive, true);
  assert.deepEqual(state.removedLocalStorage.sort(), [
    "runeverything.silike." + sessionId + ".stateRev",
    "runeverything.silike." + sessionId + ".lastUsed",
    "silike-home-order-" + sessionId,
    "silike.samples." + sessionId,
  ].sort());
  assert.match(state.confirmations[0], /shared SiLike system image and runtime downloads will stay available/i);
});

test("session clear waits for a running guest app to leave before deleting its OPFS directory", async () => {
  const sessionId = "c".repeat(32);
  const state = createBrowser({
    hash: "",
    search: "?session=" + sessionId,
    activeApp: true,
  });

  await state.clearSession();

  assert.equal(state.leaveClicks, 1);
  assert.equal(state.reloads, 1);
  assert.equal(state.removedEntries[0][0], "runeverything-silike-" + sessionId);
});

test("expired inactive IPA sessions are pruned without touching the current or recent session", async () => {
  const currentSession = "d".repeat(32);
  const expiredSession = "e".repeat(32);
  const recentSession = "f".repeat(32);
  const unknownSession = "a".repeat(32);
  const now = Date.now();
  const expiredAge = String(now - 31 * 24 * 60 * 60 * 1000);
  const state = createBrowser({
    hash: "",
    search: "?session=" + currentSession,
    existingSessionDirectories: [
      "runeverything-silike-" + currentSession,
      "runeverything-silike-" + expiredSession,
      "runeverything-silike-" + recentSession,
      "runeverything-silike-" + unknownSession,
      "silike-images",
    ],
    localStorageSeed: {
      ["runeverything.silike." + expiredSession + ".lastUsed"]: expiredAge,
      ["runeverything.silike." + expiredSession + ".stateRev"]: "7",
      ["silike-home-order-" + expiredSession]: "{}",
      ["silike.samples." + expiredSession]: "1",
      ["runeverything.silike." + recentSession + ".lastUsed"]: String(now - 2 * 24 * 60 * 60 * 1000),
    },
  });

  await new Promise(resolve => setTimeout(resolve, 20));

  assert.deepEqual(
    state.removedEntries.map(args => args[0]),
    ["runeverything-silike-" + expiredSession],
  );
  assert.ok(state.localStorageValues.has("runeverything.silike." + currentSession + ".lastUsed"));
  assert.ok(!state.localStorageValues.has("runeverything.silike." + expiredSession + ".lastUsed"));
  assert.ok(state.localStorageValues.has("runeverything.silike." + recentSession + ".lastUsed"));
  assert.ok(!state.localStorageValues.has("runeverything.silike." + expiredSession + ".stateRev"));
  assert.ok(!state.localStorageValues.has("silike-home-order-" + expiredSession));
  assert.ok(!state.localStorageValues.has("silike.samples." + expiredSession));
  assert.ok(state.existingSessionDirectories.includes("runeverything-silike-" + currentSession));
  assert.ok(state.existingSessionDirectories.includes("runeverything-silike-" + recentSession));
  assert.ok(state.existingSessionDirectories.includes("runeverything-silike-" + unknownSession));
  assert.ok(state.existingSessionDirectories.includes("silike-images"));
});

test("session clear is not shown without a valid upload session", () => {
  const state = createBrowser({hash: "", search: ""});
  assert.equal(state.clearButton, null);
});
