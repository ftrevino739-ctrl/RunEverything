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
    () => client.upload(ipa, "dmg"),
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
