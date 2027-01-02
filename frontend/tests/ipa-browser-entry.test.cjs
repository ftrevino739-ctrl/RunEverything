const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");

test("IPA without a configured API opens the browser-only engine", () => {
  const app = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const page = fs.readFileSync(path.join(root, "ipa-browser.html"), "utf8");
  const index = fs.readFileSync(path.join(root, "index.html"), "utf8");

  assert.match(app, /selectedFormat === "ipa" && !API_BASE/);
  assert.match(app, /browserIpaLink\.hidden = selectedFormat !== "ipa"/);
  assert.match(app, /dropzone\.hidden = browserOnlyIpa/);
  assert.match(app, /runFileButton\.hidden = browserOnlyIpa/);
  assert.match(app, /no se usa API local, PowerShell, Docker ni localhost/);
  assert.match(index, /id="run-ipa-browser"/);
  assert.match(page, /https:\/\/nearbycoder\.github\.io\/web-sim\/studio\//);
  assert.match(page, /referrerpolicy="no-referrer"/);
  assert.match(page, /Abrir en otra pestaña/);
});

test("the embedded browser engine documents its supported IPA limits", () => {
  const app = fs.readFileSync(path.join(root, "app.js"), "utf8");
  assert.match(app, /IPA ARM64 sin cifrar de hasta 128 MiB/);
});
