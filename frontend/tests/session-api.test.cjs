const assert = require("node:assert/strict");
const { test } = require("node:test");
const { File } = require("node:buffer");

global.window = global;
require("../session-api.js");

const Client = global.RunEverythingSessionClient;

test("client uploads, creates a session, controls desktop and revokes access", async () => {
  const calls = [];
  const sessionId = "d".repeat(32);
  const sessionToken = "session-token-test-value-123456789012345";

  const fakeFetch = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith("/api/files/deb")) {
      return Response.json({
        id: "a".repeat(32),
        upload_token: "upload-token-test-value-123456789012345",
        filename: "demo.deb",
      });
    }
    if (url.endsWith("/api/sessions")) {
      return Response.json({ id: sessionId, session_token: sessionToken, status: "ready" }, { status: 201 });
    }
    if (url.endsWith("/applications")) {
      return Response.json({ applications: [{ id: "xterm", name: "Terminal" }] });
    }
    if (url.endsWith("/launch")) {
      return Response.json({ status: "launching" });
    }
    if (url.endsWith("/screen")) {
      return new Response(new Blob(["png-frame"]), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }
    if (url.endsWith("/input/click")) {
      return Response.json({ status: "sent" });
    }
    if (url.endsWith("/input/text")) {
      return Response.json({ status: "sent" });
    }
    if (url.endsWith("/input/key")) {
      return Response.json({ status: "sent" });
    }
    if (url === `https://api.example.test/api/sessions/${sessionId}` && options.method === "DELETE") {
      return Response.json({ status: "deleted" });
    }
    if (url === `https://api.example.test/api/sessions/${sessionId}`) {
      return Response.json({ id: sessionId, status: "running" });
    }
    throw new Error(`Unexpected request: ${url}`);
  };

  const client = new Client({
    baseUrl: "https://api.example.test/",
    fetch: fakeFetch,
  });
  assert.equal(client.baseUrl, "https://api.example.test");

  const file = new File(["fake-deb"], "demo.deb", {
    type: "application/vnd.debian.binary-package",
  });
  const uploaded = await client.upload(file);
  assert.equal(uploaded.id, "a".repeat(32));

  const session = await client.createSession(uploaded.id);
  assert.equal(session.id, sessionId);
  assert.equal(client.uploadToken, null);
  assert.equal(client.sessionToken, sessionToken);

  const state = await client.state();
  assert.equal(state.status, "running");
  const applications = await client.applications();
  assert.equal(applications.applications[0].id, "xterm");
  assert.equal((await client.launch("xterm")).status, "launching");
  assert.equal((await client.screen()).type, "image/png");
  assert.equal((await client.input("click", { x: 2, y: 3, button: "left" })).status, "sent");
  assert.equal((await client.input("text", { text: "hello" })).status, "sent");
  assert.equal((await client.input("key", { key: "Return" })).status, "sent");
  assert.equal((await client.stop()).status, "deleted");
  assert.equal(client.sessionId, null);
  assert.equal(client.sessionToken, null);

  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.headers.get("Authorization"), null);
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    file_id: "a".repeat(32),
    upload_token: "upload-token-test-value-123456789012345",
  });

  for (const call of calls.slice(2)) {
    assert.equal(call.options.headers.get("Authorization"), `Bearer ${sessionToken}`);
    assert.ok(!call.url.includes(sessionToken), "session token must not appear in URL");
    assert.equal(call.options.cache, "no-store");
  }
});


test("client starts an Android host session with the one-time APK token and routes desktop calls locally", async () => {
  const calls = [];
  const client = new Client({
    baseUrl: "http://127.0.0.1:8000",
    androidAgentUrl: "http://127.0.0.1:8011",
    fetch: async (url, options = {}) => {
      calls.push({ url, options });
      if (url.endsWith("/api/files/apk")) {
        return Response.json({
          id: "d".repeat(32),
          upload_token: "android-upload-token-12345678901234567890",
          format: "apk",
          metadata: { Package: "com.example.android" },
        });
      }
      if (url.endsWith("/health")) return Response.json({ available: true });
      if (url.endsWith("/sessions")) {
        return Response.json({
          id: "e".repeat(32),
          session_token: "android-session-token-12345678901234567890",
        }, { status: 201 });
      }
      if (url.endsWith("/applications")) return Response.json({ applications: [{ id: "com.example.android" }] });
      if (url.endsWith("/launch")) return Response.json({ started: true });
      if (url.endsWith("/screen")) return new Response(new Blob(["png"], { type: "image/png" }));
      if (url.endsWith("/input/button")) return Response.json({ accepted: true });
      if (options.method === "DELETE") return Response.json({ stopped: true });
      throw new Error("Unexpected request: " + url);
    },
  });
  const apk = new File(["apk archive"], "sample.apk", { type: "application/vnd.android.package-archive" });
  const upload = await client.upload(apk, "apk");
  assert.equal((await client.androidRuntimeHealth()).available, true);
  const session = await client.createAndroidSession(upload.id, upload.metadata.Package);
  assert.equal(session.id, "e".repeat(32));
  assert.equal(client.uploadToken, null);
  assert.equal(client.sessionBackend, "android");
  assert.deepEqual((await client.applications()).applications, [{ id: "com.example.android" }]);
  await client.launch("com.example.android");
  assert.equal((await client.screen()).type, "image/png");
  assert.deepEqual(await client.input("button", { x: 5, y: 6, action: "down" }), { accepted: true });
  assert.deepEqual(await client.stop(), { stopped: true });
  assert.equal(client.sessionId, null);
  assert.ok(calls.some(call => call.url === "http://127.0.0.1:8011/sessions"));
  assert.ok(calls.every(call => !call.url.includes("android-session-token")));
  const sessionCalls = calls.filter(call => call.url.includes("/sessions/"));
  assert.ok(sessionCalls.every(call => call.options.headers.get("Authorization") === "Bearer android-session-token-12345678901234567890"));
});


test("API-backed sessions retain the /api prefix after adding the Android agent", async () => {
  const calls = [];
  const client = new Client({
    baseUrl: "https://api.example.test",
    fetch: async (url, options = {}) => {
      calls.push({ url, options });
      if (url.endsWith("/api/files/deb")) {
        return Response.json({ id: "a".repeat(32), upload_token: "deb-upload-token-12345678901234567890" });
      }
      return Response.json({ id: "b".repeat(32), session_token: "deb-session-token-12345678901234567890" });
    },
  });
  const deb = new File(["deb"], "sample.deb", { type: "application/vnd.debian.binary-package" });
  const uploaded = await client.upload(deb, "deb");
  await client.createSession(uploaded.id, "deb");
  await client.applications();
  assert.ok(calls.some(call => call.url === `https://api.example.test/api/sessions/${"b".repeat(32)}/applications`));
});


test("client rejects unauthenticated desktop actions and unsupported input kinds", async () => {
  const client = new Client({
    baseUrl: "https://api.example.test",
    fetch: async () => {
      throw new Error("fetch should not be called");
    },
  });

  await assert.rejects(
    () => client.screen(),
    (error) => error.name === "RunEverythingApiError" && error.status === 401,
  );
  client.sessionId = "e".repeat(32);
  client.sessionToken = "secret-session-token-123456789012345";
  await assert.rejects(
    () => client.input("shell", { command: "id" }),
    (error) => error.name === "RunEverythingApiError",
  );
});


test("client routes IPA uploads to the IPA inspection endpoint without creating a session", async () => {
  const calls = [];
  const client = new Client({
    baseUrl: "https://api.example.test",
    fetch: async (url, options) => {
      calls.push({ url, options });
      return Response.json({
        id: "b".repeat(32),
        upload_token: "ipa-upload-token-12345678901234567890",
        format: "ipa",
        execution: { available: false, mode: "validated-upload" },
        metadata: { "Bundle Identifier": "com.example.sample" },
      });
    },
  });
  const ipa = new File(["ipa archive"], "sample.ipa", { type: "application/octet-stream" });
  const result = await client.upload(ipa, "ipa");

  assert.equal(result.format, "ipa");
  assert.equal(result.metadata["Bundle Identifier"], "com.example.sample");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.example.test/api/files/ipa");
  assert.equal(calls[0].options.method, "POST");
  assert.ok(calls[0].options.body instanceof FormData);
  assert.equal(client.uploadToken, "ipa-upload-token-12345678901234567890");
  assert.equal(client.sessionId, null);
});

test("client rejects unsupported upload formats before making a request", async () => {
  const client = new Client({
    baseUrl: "https://api.example.test",
    fetch: async () => { throw new Error("fetch should not be called"); },
  });
  const ipa = new File(["ipa archive"], "sample.ipa", { type: "application/octet-stream" });
  await assert.rejects(
    () => client.upload(ipa, "rpm"),
    (error) => error.name === "RunEverythingApiError",
  );
});


test("client checks local SiLike runtime readiness without a session token", async () => {
  const calls = [];
  const client = new Client({
    baseUrl: "http://127.0.0.1:8000",
    fetch: async (url, options) => {
      calls.push({ url, options });
      return Response.json({
        runtime: "silike",
        available: false,
        status: "assets-missing",
        missing: ["runtime/", "root-image/"],
      });
    },
  });

  const health = await client.iosRuntimeHealth();
  assert.equal(health.available, false);
  assert.deepEqual(health.missing, ["runtime/", "root-image/"]);
  assert.equal(calls[0].url, "http://127.0.0.1:8000/api/ios/runtime/health");
  assert.equal(calls[0].options.headers.get("Authorization"), null);
});


test("client compiles every pinned SiLike WASM module before reporting IPA runtime ready", async () => {
  const calls = [];
  const runtimeId = "a".repeat(64);
  const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
  const client = new Client({
    baseUrl: "https://api.example.test",
    fetch: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith("/api/ios/runtime/health")) return Response.json({
        runtime: "silike", available: true, status: "ready", missing: [],
        checks: { runtime_files: true, root_image_parts: true },
      });
      if (url.endsWith("/ios-runtime/")) return new Response("<!doctype html>", {
        headers: {
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      });
      if (url.endsWith("/ios-runtime/prepared.json")) return Response.json({
        runtime: { id: runtimeId, base: "./runtime/" + runtimeId + "/" },
      });
      if (url.endsWith(".wasm")) return new Response(wasm, {
        headers: { "Content-Type": "application/wasm" },
      });
      throw new Error("Unexpected request: " + url);
    },
  });
  const health = await client.iosRuntimeHealth();
  assert.equal(health.available, true);
  assert.equal(health.status, "wasm-compiled");
  assert.deepEqual(health.checks.browser_wasm_compilation.map(item => item.name).sort(),
    ["neo_wgsl.wasm", "silike-runtime.wasm", "silike-shaders.wasm"].sort());
  assert.ok(health.checks.browser_wasm_compilation.every(item => item.ok && item.bytes === 8));
  assert.equal(calls.length, 6);
  assert.ok(calls.every(call => call.options.headers.get("Authorization") === null));
});

test("client refuses IPA runtime when the API page lacks cross-origin isolation headers", async () => {
  const calls = [];
  const client = new Client({
    baseUrl: "https://api.example.test",
    fetch: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith("/api/ios/runtime/health")) return Response.json({
        runtime: "silike", available: true, status: "ready", missing: [],
      });
      if (url.endsWith("/ios-runtime/")) return new Response("<!doctype html>", {
        headers: { "Cross-Origin-Opener-Policy": "same-origin" },
      });
      throw new Error("Unexpected request: " + url);
    },
  });
  const health = await client.iosRuntimeHealth();
  assert.equal(health.available, false);
  assert.equal(health.status, "runtime-isolation-headers-missing");
  assert.ok(health.missing.includes("Cross-Origin-Embedder-Policy: require-corp"));
  assert.equal(calls.some(call => call.url.endsWith("/ios-runtime/prepared.json")), false);
});


test("client blocks IPA runtime when a downloaded SiLike WASM module cannot compile", async () => {
  const runtimeId = "b".repeat(64);
  const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
  const client = new Client({
    baseUrl: "https://api.example.test",
    fetch: async url => {
      if (url.endsWith("/api/ios/runtime/health")) return Response.json({
        runtime: "silike", available: true, status: "ready", missing: [],
      });
      if (url.endsWith("/ios-runtime/")) return new Response("<!doctype html>", {
        headers: {
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      });
      if (url.endsWith("/ios-runtime/prepared.json")) return Response.json({
        runtime: { id: runtimeId, base: "./runtime/" + runtimeId + "/" },
      });
      if (url.endsWith("neo_wgsl.wasm")) return new Response("not wasm");
      if (url.endsWith(".wasm")) return new Response(wasm);
      throw new Error("Unexpected request: " + url);
    },
  });
  const health = await client.iosRuntimeHealth();
  assert.equal(health.available, false);
  assert.equal(health.status, "wasm-compilation-failed");
  assert.ok(health.missing.some(item => item.includes("neo_wgsl.wasm")));
});


test("client routes APK uploads to the APK inspection endpoint", async () => {
  const calls = [];
  const client = new Client({
    baseUrl: "https://api.example.test",
    fetch: async (url, options) => {
      calls.push({ url, options });
      return Response.json({
        id: "c".repeat(32),
        upload_token: "apk-upload-token-12345678901234567890",
        format: "apk",
        execution: { available: false, mode: "validated-upload" },
        metadata: { Package: "com.example.android" },
      });
    },
  });
  const apk = new File(["apk archive"], "sample.apk", { type: "application/vnd.android.package-archive" });
  const result = await client.upload(apk);
  assert.equal(result.format, "apk");
  assert.equal(result.metadata.Package, "com.example.android");
  assert.equal(calls[0].url, "https://api.example.test/api/files/apk");
  assert.equal(calls[0].options.method, "POST");
  assert.equal(client.sessionId, null);
});

test("client routes DMG uploads to the DMG inspection endpoint", async () => {
  const calls = [];
  const client = new Client({
    baseUrl: "https://api.example.test",
    fetch: async (url, options) => {
      calls.push({ url, options });
      return Response.json({
        id: "f".repeat(32),
        upload_token: "dmg-upload-token-12345678901234567890",
        format: "dmg",
        execution: { available: false, mode: "validated-upload" },
        metadata: { Container: "Apple UDIF disk image" },
      });
    },
  });
  const dmg = new File(["dmg image"], "sample.dmg", { type: "application/x-apple-diskimage" });
  const result = await client.upload(dmg);
  assert.equal(result.format, "dmg");
  assert.equal(result.metadata.Container, "Apple UDIF disk image");
  assert.equal(calls[0].url, "https://api.example.test/api/files/dmg");
  assert.equal(calls[0].options.method, "POST");
  assert.equal(client.sessionId, null);
});



test("iOS browser preflight accepts a non-isolated GitHub Pages opener when runtime capabilities exist", async () => {
  const ready = {
    crossOriginIsolated: false,
    Worker: function Worker() {},
    WebAssembly: { instantiate() {} },
    DecompressionStream: function DecompressionStream() {},
    navigator: {
      storage: { getDirectory() {} },
      gpu: { requestAdapter: async () => ({ requestDevice: async () => ({ destroy() {} }) }) },
    },
  };
  assert.deepEqual(await global.RunEverythingIOSBrowserReadiness(ready), {
    available: true,
    missing: [],
  });

  const noDevice = await global.RunEverythingIOSBrowserReadiness({
    crossOriginIsolated: false,
    Worker: function Worker() {},
    WebAssembly: { instantiate() {} },
    DecompressionStream: function DecompressionStream() {},
    navigator: {
      storage: { getDirectory() {} },
      gpu: { requestAdapter: async () => ({ requestDevice: async () => { throw new Error("device unavailable"); } }) },
    },
  });
  assert.equal(noDevice.available, false);
  assert.match(noDevice.missing.join(" "), /WebGPU device/);
  const noAdapter = await global.RunEverythingIOSBrowserReadiness({
    crossOriginIsolated: false,
    Worker: function Worker() {},
    WebAssembly: { instantiate() {} },
    DecompressionStream: function DecompressionStream() {},
    navigator: {
      storage: { getDirectory() {} },
      gpu: { requestAdapter: async () => null },
    },
  });
  assert.equal(noAdapter.available, false);
  assert.match(noAdapter.missing.join(" "), /WebGPU adapter/);

  const unsupported = await global.RunEverythingIOSBrowserReadiness({
    navigator: { storage: {} },
  });
  assert.equal(unsupported.available, false);
  assert.doesNotMatch(unsupported.missing.join(" "), /SharedArrayBuffer|cross-origin isolation/);
  assert.match(unsupported.missing.join(" "), /Web Workers/);
  assert.match(unsupported.missing.join(" "), /WebAssembly/);
  assert.match(unsupported.missing.join(" "), /gzip/);
  assert.match(unsupported.missing.join(" "), /OPFS/);
  assert.match(unsupported.missing.join(" "), /WebGPU/);
});


test("Android and macOS runtimes never fall back to localhost when remote endpoints are absent", async () => {
  const calls = [];
  const client = new Client({
    baseUrl: "https://api.example.test",
    fetch: async (url) => {
      calls.push(url);
      throw new Error("unexpected network request");
    },
  });

  await assert.rejects(
    () => client.androidRuntimeHealth(),
    (error) => error.name === "RunEverythingApiError" && /Android remoto/.test(error.message),
  );
  await assert.rejects(
    () => client.dmgRuntimeHealth(),
    (error) => error.name === "RunEverythingApiError" && /macOS remoto/.test(error.message),
  );
  await assert.rejects(
    () => client.createAndroidSession("a".repeat(32), "com.example.app"),
    (error) => error.name === "RunEverythingApiError" && /Android remoto/.test(error.message),
  );
  await assert.rejects(
    () => client.createDmgSession("b".repeat(32)),
    (error) => error.name === "RunEverythingApiError" && /macOS remoto/.test(error.message),
  );
  assert.deepEqual(calls, []);
});
