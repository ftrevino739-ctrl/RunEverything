const assert = require("node:assert/strict");
const { test } = require("node:test");
const { File } = require("node:buffer");

global.window = global;
require("../session-api.js");
const Client = global.RunEverythingSessionClient;

test("Android browser client completes authenticated emulator control flow", async () => {
  const calls = [];
  const id = "b".repeat(32);
  const token = "android-session-token-123456789012345";
  const fakeFetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === "http://127.0.0.1:8000/api/files/apk") return Response.json({
      id: "a".repeat(32), upload_token: "upload-token-1234567890123456789012345",
    });
    if (url === "http://127.0.0.1:8011/health") return Response.json({ available: true });
    if (url === "http://127.0.0.1:8011/sessions") return Response.json({ id, session_token: token }, { status: 201 });
    if (url.endsWith("/applications")) return Response.json({ applications: [{ id: "com.example.app", name: "Example" }] });
    if (url.endsWith("/launch")) return Response.json({ status: "launched" });
    if (url.endsWith("/screen")) return new Response(new Blob(["png"]), { headers: { "Content-Type": "image/png" } });
    if (url.endsWith("/input/button") || url.endsWith("/input/move") || url.endsWith("/input/text") || url.endsWith("/input/key")) return Response.json({ status: "sent" });
    if (url.endsWith("/sessions/" + id) && options.method === "DELETE") return Response.json({ stopped: true });
    throw new Error("Unexpected Android request: " + url);
  };
  const client = new Client({ baseUrl: "http://127.0.0.1:8000", fetch: fakeFetch, androidAgentUrl: "http://127.0.0.1:8011" });
  const upload = await client.upload(new File(["apk"], "demo.apk"), "apk");
  assert.equal(upload.id, "a".repeat(32));
  assert.equal((await client.androidRuntimeHealth()).available, true);
  const session = await client.createAndroidSession(upload.id, "com.example.app");
  assert.equal(session.id, id);
  assert.equal(client.uploadToken, null);
  assert.equal((await client.applications()).applications[0].id, "com.example.app");
  assert.equal((await client.launch("com.example.app")).status, "launched");
  assert.equal((await client.screen()).type, "image/png");
  await client.input("button", { x: 40, y: 50, button: "left", action: "down" });
  await client.input("move", { x: 41, y: 51 });
  await client.input("text", { text: "hello" });
  await client.input("key", { key: "Return" });
  assert.equal((await client.stop()).stopped, true);
  assert.equal(client.sessionId, null);
  assert.ok(calls.some(call => call.url.endsWith("/input/button")));
  assert.ok(calls.some(call => new Headers(call.options.headers || {}).get("Authorization") === "Bearer " + token));
});

test("Darling browser client requires and sends explicit launch approval", async () => {
  const calls = [];
  const id = "c".repeat(32);
  const token = "darling-session-token-123456789012345";
  const fakeFetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === "http://127.0.0.1:8000/api/files/dmg") return Response.json({
      id: "d".repeat(32), upload_token: "upload-token-1234567890123456789012345",
    });
    if (url === "http://127.0.0.1:8012/health") return Response.json({ available: true });
    if (url === "http://127.0.0.1:8012/sessions") return Response.json({ id, session_token: token }, { status: 201 });
    if (url.endsWith("/applications")) return Response.json({ applications: [{ id: "/Volumes/Demo/Demo.app", name: "Demo" }] });
    if (url.endsWith("/launch")) return Response.json({ status: "launched" });
    if (url.endsWith("/screen")) return new Response(new Blob(["png"]), { headers: { "Content-Type": "image/png" } });
    if (url.endsWith("/input/button")) return Response.json({ status: "sent" });
    if (url.endsWith("/sessions/" + id) && options.method === "DELETE") return Response.json({ stopped: true });
    throw new Error("Unexpected Darling request: " + url);
  };
  const client = new Client({ baseUrl: "http://127.0.0.1:8000", fetch: fakeFetch, dmgAgentUrl: "http://127.0.0.1:8012" });
  const upload = await client.upload(new File(["dmg"], "demo.dmg"), "dmg");
  assert.equal(upload.id, "d".repeat(32));
  assert.equal((await client.dmgRuntimeHealth()).available, true);
  const session = await client.createDmgSession(upload.id);
  assert.equal(session.id, id);
  assert.equal((await client.applications()).applications[0].id, "/Volumes/Demo/Demo.app");
  await client.launch("/Volumes/Demo/Demo.app", { approved: true });
  const launchCall = calls.find(call => call.url.endsWith("/launch"));
  assert.equal(JSON.parse(launchCall.options.body).approved, true);
  assert.equal((await client.screen()).type, "image/png");
  await client.input("button", { x: 10, y: 20, button: "left", action: "down" });
  assert.equal((await client.stop()).stopped, true);
});
