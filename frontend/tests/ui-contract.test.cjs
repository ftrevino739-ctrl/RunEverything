const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
const app = fs.readFileSync(path.join(__dirname, "../app.js"), "utf8");

test("published page loads the capability client before the UI controller", () => {
  const clientIndex = html.indexOf('src="./session-api.js"');
  const appIndex = html.indexOf('src="./app.js"');
  assert.notEqual(clientIndex, -1);
  assert.ok(appIndex > clientIndex);
});

test("page exposes the single-app desktop controls without a server form", () => {
  for (const id of [
    "connection-state", "file", "start-session", "stop-session",
    "applications", "launch-app", "refresh-apps", "refresh-screen", "desktop-frame", "welcome",
    "desktop-screen", "session-state",
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `missing UI control: ${id}`);
  }
  assert.match(html, /accept="\.deb,\.exe,application\/vnd\.debian\.binary-package,application\/vnd\.microsoft\.portable-executable"/);
  assert.doesNotMatch(html, /Servidor de ejecución|api-url|save-server/);
});

test("UI connects to local runtime and uses capability APIs", () => {
  for (const expression of [
    "new RunEverythingSessionClient",
    "http://127.0.0.1:8000",
    "/api/health",
    "checkLocalRuntime()",
    "client.upload(selectedFile)",
    "client.createSession(uploadInfo.id, format)",
    "client.applications()",
    "client.launch(appSelect.value)",
    "client.screen()",
    'client.input("move"',
    'client.input("button"',
    'client.input("text"',
    'client.input("key"',
    "client.stop()",
    "URL.revokeObjectURL",
  ]) {
    assert.ok(app.includes(expression), `missing session operation: ${expression}`);
  }
  assert.match(app, /1280 \/ rect\.width/);
  assert.match(app, /800 \/ rect\.height/);
  assert.match(html, /class="dock"/);
  assert.match(app, /pointerdown/);
  assert.match(app, /pointerup/);
});
