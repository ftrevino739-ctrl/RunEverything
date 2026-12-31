const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
const app = fs.readFileSync(path.join(__dirname, "../app.js"), "utf8");
const sessionApi = fs.readFileSync(path.join(__dirname, "../session-api.js"), "utf8");
const runtimeConfig = fs.readFileSync(path.join(__dirname, "../runtime-config.js"), "utf8");
const ipaBridge = fs.readFileSync(path.join(__dirname, "../../backend/app/ios_runtime_bridge.js"), "utf8");

test("published page loads the capability client before the UI controller", () => {
  const configIndex = html.indexOf('src="./runtime-config.js"');
  const clientIndex = html.indexOf('src="./session-api.js"');
  const appIndex = html.indexOf('src="./app.js"');
  assert.notEqual(configIndex, -1);
  assert.ok(clientIndex > configIndex);
  assert.ok(appIndex > clientIndex);
});

test("page exposes the single-app desktop controls without a server form", () => {
  for (const id of [
    "connection-state", "execute-shortcut", "taskbar-execute", "execute-dialog", "execute-form",
    "file-type", "file", "run-file", "status", "package-status", "stop-session", "applications", "launch-app",
    "refresh-apps", "refresh-screen", "desktop-frame", "desktop-screen", "session-state",
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `missing UI control: ${id}`);
  }
  assert.match(html, /value="apk"/);
  assert.match(html, /value="ipa"/);
  assert.match(html, /value="dmg"/);
  assert.match(html, /class="taskbar"/);
  assert.match(html, /class="apple-button primary"/);
  assert.match(html, /id="connect-local-ipa"/);
  assert.match(html, /id="file"[^>]*disabled/);
  assert.doesNotMatch(html, /id="welcome"|VIRTUAL APP LAB|neon|gold/i);
  assert.doesNotMatch(html, /Servidor de ejecución|api-url|save-server/);
});

test("remote API remains configurable and loopback fallback is IPA-only", () => {
  for (const expression of [
    "new RunEverythingSessionClient",
    "window.RUNEVERYTHING_API_URL",
    "/api/health",
    "checkRemoteRuntime()",
    "client.upload(selectedFile, format)",
    "client.createSession(uploadInfo.id, format)",
    "client.applications()",
    "client.launch(appSelect.value)",
    "client.screen()",
    'sendPointerInput("move"',
    'sendPointerInput("button"',
    'client.input("text"',
    'client.input("key"',
    "client.stop()",
    "URL.revokeObjectURL",
  ]) {
    assert.ok(app.includes(expression), `missing session operation: ${expression}`);
  }
  assert.match(app, /RUNEVERYTHING_API_URL\s*\|\|\s*""/);
  assert.match(app, /const LOCAL_IPA_API_BASE = "http:\/\/127\.0\.0\.1:8000"/);
  assert.match(app, /API_BASE \|\| \(fileTypeSelect\.value === "ipa" \? LOCAL_IPA_API_BASE : ""\)/);
  assert.match(app, /localIpaOnly = !API_BASE && selectedFormat === "ipa"/);
  assert.match(app, /navigator\.permissions\?\.query/);
  assert.ok(app.includes('"loopback-network"'));
  assert.doesNotMatch(app, /["']local-network["']/,
    "LAN permission must never be treated as authorization for 127.0.0.1");
  const permissionReader = app.slice(app.indexOf("async function loopbackPermissionState"), app.indexOf("async function checkRemoteRuntime"));
  assert.match(permissionReader, /name: "loopback-network"/);
  assert.match(permissionReader, /catch[\s\S]*return "prompt"/);
  assert.match(app, /permissionState !== "granted"/);
  assert.match(app, /localIpaConnectButton\.addEventListener\("click"/);
  assert.match(app, /checkRemoteRuntime\(\{ connectLocal: true \}\)/);
  const permissionGate = app.indexOf("if (localIpaOnly && !connectLocal)");
  const firstLocalFetch = app.indexOf("const response = await fetch");
  assert.ok(permissionGate >= 0 && firstLocalFetch > permissionGate,
    "loopback API fetch must be behind the permission gate or an explicit button gesture");
  assert.doesNotMatch(app, /access-control-request-private-network|access-control-allow-private-network/i);
  assert.match(app, /fileTypeSelect\.addEventListener\("change"/);
  assert.match(sessionApi, /options\.baseUrl\s*\?\?\s*root\.RUNEVERYTHING_API_URL\s*\?\?\s*""/);
  assert.match(runtimeConfig, /window\.RUNEVERYTHING_API_URL\s*=\s*""/);
  assert.match(app, /127\.0\.0\.1 apunta al iPad, no al PC/);
  assert.match(html, /class="taskbar"/);
  assert.match(app, /desktopImage\.naturalWidth/);
  assert.match(app, /desktopImage\.naturalHeight/);
  assert.ok(app.includes("client.androidRuntimeHealth()"));
  assert.ok(app.includes("client.createAndroidSession(uploadInfo.id, uploadInfo.metadata.Package)"));
  assert.ok(app.includes("client.dmgRuntimeHealth()"));
  assert.ok(app.includes("client.createDmgSession(uploadInfo.id)"));
  assert.ok(app.includes("window.confirm"));
  assert.match(app, /pointerdown/);
  assert.match(app, /pointerup/);
});

test("published Pages loopback smoke test requires permission and a user gesture", () => {
  const smoke = fs.readFileSync(path.join(__dirname, "../../scripts/test-ipa-pages-loopback.mjs"), "utf8");
  assert.ok(smoke.includes('permissions: ["loopbackNetwork"]'));
  assert.ok(smoke.includes('localRequestsBeforeGesture'));
  assert.ok(smoke.includes('Input.dispatchMouseEvent'));
  assert.ok(smoke.includes("PAGES LOOPBACK API CONNECTION PASSED"));
  assert.ok(smoke.includes("PAGES IPA-ONLY FALLBACK PASSED"));
  assert.ok(smoke.includes('value = \'apk\''));
});

test("IPA local API launcher starts FastAPI without Docker and stays on loopback", () => {
  const launcher = fs.readFileSync(path.join(__dirname, "../../scripts/Start-IPA-Local.ps1"), "utf8");
  assert.match(launcher, /python 3\.10 o posterior/i);
  assert.match(launcher, /--host 127\.0\.0\.1 --port 8000/);
  assert.match(launcher, /RUNEVERYTHING_ALLOWED_ORIGINS/);
  assert.match(launcher, /Install-SiLikeRuntime\.ps1 -SkipApiRestart/);
  assert.match(app, /Chrome\/Edge solicitará permiso/);
  assert.match(app, /Loopback network/);
  assert.match(app, /aún no se ha enviado ninguna solicitud a localhost/i);
  assert.doesNotMatch(launcher, /docker compose|docker\.exe|Start-Process.*docker/i);
  assert.match(launcher, /No se requiere para inspeccionar\/instalar IPAs|no necesarios para inspeccionar\/instalar IPAs/i);
});


test("IPA flow opens the configured remote runtime and transfers through a one-time fragment bridge", () => {
  assert.ok(app.includes("client.iosRuntimeHealth()"));
  assert.ok(app.includes('window.open("about:blank", "_blank")'));
  assert.ok(app.includes("runtimeWindow.location.replace(runtimeUrl)"));
  assert.ok(app.includes("client.baseUrl}/ios-runtime/"));
  assert.ok(app.includes("session=${encodeURIComponent(uploadInfo.id)}"));
  assert.ok(app.includes("if (!runtimeWindow)"));
  assert.ok(app.includes("token: client.uploadToken"));
  assert.ok(ipaBridge.includes("history.replaceState"));
  assert.ok(ipaBridge.includes("Authorization: `Bearer ${uploadToken}`"));
  assert.ok(ipaBridge.includes('document.querySelector("#ipa")'));
  assert.ok(ipaBridge.includes('dispatchEvent(new Event("change"'));
  assert.match(html, /id="package-status"/);
  assert.ok(app.includes("packageStatus.textContent = message"));
  assert.ok(app.includes("SiLike está preparando su sistema"));
  assert.ok(app.includes("scripts/install-silike-runtime.py"));
  assert.ok(app.includes("equipo que ejecuta la API"));
  assert.ok(app.includes("imagen de compatibilidad"));
  assert.ok(app.includes("no hace falta descargar un IPSW de Apple"));
});


test("IPA preflight exposes binary compatibility metadata and blocks encrypted binaries", () => {
  assert.match(app, /Encryption:\s*"Cifrado"/);
  assert.match(app, /"Uses Metal":\s*"Utiliza Metal"/);
  assert.match(app, /"Graphics Compatibility":\s*"Compatibilidad gráfica"/);
  const encryptedGuard = app.indexOf('if (encryption === "Encrypted")');
  const unknownGuard = app.indexOf("if (!supportedEncryptionStates.has(encryption))");
  const runtimeCheck = app.indexOf("client.iosRuntimeHealth()", encryptedGuard);
  assert.ok(encryptedGuard >= 0, "missing encrypted IPA preflight");
  assert.ok(unknownGuard > encryptedGuard, "unknown encryption state must be rejected after explicit encrypted handling");
  assert.ok(runtimeCheck > unknownGuard, "IPA must have a verified clear encryption state before runtime readiness/launch");
  assert.ok(app.includes('"Not encrypted (cryptid=0)"'));
  assert.ok(app.includes('"Not encrypted (all slices cryptid=0)"'));
  assert.ok(app.includes("No se pudo confirmar que todas las arquitecturas"));
  assert.ok(app.includes("SiLike solo admite IPAs sin cifrar."));
  assert.ok(app.includes("RunEverything no intentará descifrarla."));
  assert.ok(app.includes('$("#start-session").disabled = true;'));
});
