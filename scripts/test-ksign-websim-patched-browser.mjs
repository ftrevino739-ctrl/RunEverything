#!/usr/bin/env node
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const root = process.env.PLAYWRIGHT_ROOT;
const engineRoot = path.resolve(process.env.WEBSIM_ENGINE_DIR ?? "");
const ipaPath = process.env.KSIGN_IPA;
const reportPath = process.env.WEBSIM_PATCHED_REPORT ?? "ksign-websim-patched-report.json";
const screenshotPath = process.env.WEBSIM_PATCHED_SCREENSHOT ?? "ksign-websim-patched-screen.png";
if (!root || !ipaPath || !process.env.WEBSIM_ENGINE_DIR) {
  throw new Error("PLAYWRIGHT_ROOT, WEBSIM_ENGINE_DIR and KSIGN_IPA are required.");
}

const require = createRequire(path.join(root, "package.json"));
const { chromium } = require("playwright");
const { PNG } = require("pngjs");

const MIME = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".wasm", "application/wasm"],
  [".woff2", "font/woff2"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".ipa", "application/octet-stream"],
  [".apk", "application/octet-stream"],
]);

async function fileForPath(urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath); }
  catch { return null; }
  const requested = path.resolve(engineRoot, "." + decoded);
  if (requested !== engineRoot && !requested.startsWith(engineRoot + path.sep)) return null;
  let target = requested;
  try {
    const info = await fs.stat(target);
    if (info.isDirectory()) target = path.join(target, "index.html");
    const final = await fs.stat(target);
    return final.isFile() ? target : null;
  } catch {
    if (!path.extname(target)) {
      try {
        const alternate = target + ".html";
        const info = await fs.stat(alternate);
        if (info.isFile()) return alternate;
      } catch {}
    }
    return null;
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const file = await fileForPath(url.pathname);
  if (!file) {
    res.writeHead(404, { "Cache-Control": "no-store" });
    res.end("Not found");
    return;
  }
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, {
      "Content-Type": MIME.get(path.extname(file).toLowerCase()) ?? "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    });
    res.end(data);
  } catch (error) {
    res.writeHead(500, { "Cache-Control": "no-store" });
    res.end(String(error));
  }
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const address = server.address();
const origin = "http://127.0.0.1:" + address.port;

const pageErrors = [];
const consoleErrors = [];
const propertyDiagnostics = [];
const failedRequests = [];
const report = {
  target: origin + "/studio/",
  engine: "current-source Web Sim Studio with same-origin iOS/Core Data adapters",
  sourceRef: null,
  emulatedIOSVersion: null,
  coreDataInitializersPatched: false,
  ipa: path.basename(ipaPath),
  patchedBundleLoaded: false,
  pageLoaded: false,
  fileInputFound: false,
  ipaSelected: false,
  appName: null,
  shellVisible: false,
  failureVisible: false,
  failureText: null,
  loadingVisible: null,
  viewport: null,
  canvasElements: [],
  screenshotColors: 0,
  interactionAttempted: false,
  interactionControl: null,
  interactionVerified: false,
  pageErrors,
  consoleErrors,
  failedRequests,
  controls: [],
  success: false,
};

function colorCount(bytes) {
  const png = PNG.sync.read(bytes);
  const colors = new Set();
  const stride = Math.max(1, Math.floor(Math.sqrt((png.width * png.height) / 20000)));
  for (let y = 0; y < png.height; y += stride) {
    for (let x = 0; x < png.width; x += stride) {
      const offset = (y * png.width + x) * 4;
      if (png.data[offset + 3] < 8) continue;
      colors.add(
        (png.data[offset] << 24) |
        (png.data[offset + 1] << 16) |
        (png.data[offset + 2] << 8) |
        png.data[offset + 3]
      );
      if (colors.size >= 8192) return colors.size;
    }
  }
  return colors.size;
}

try {
  const manifest = JSON.parse(await fs.readFile(path.join(engineRoot, "ENGINE-MANIFEST.json"), "utf8"));
  report.sourceRef = manifest.sourceRef ?? null;
  report.emulatedIOSVersion = manifest.availabilityShim?.emulatedVersion ?? null;
  report.coreDataInitializersPatched =
    manifest.compatibility?.symbols?.includes("NSPersistentContainer.initWithName:") === true &&
    manifest.compatibility?.symbols?.includes("NSPersistentContainer.initWithName:managedObjectModel:") === true &&
    manifest.compatibility?.symbols?.includes("NSManagedObjectContext.setAutomaticallyMergesChangesFromParent:") === true &&
    manifest.compatibility?.symbols?.includes("SwiftUI.StateObject.wrappedValue via native LazyState getter stub") === true;
  report.stateObjectFieldInjectionPatched =
    manifest.compatibility?.symbols?.includes("SwiftUI.StateObject field injection as LazyState") === true;
  report.patchedBundleLoaded =
    report.sourceRef === "238b71f40ce336911d0213efa69900cc747e2987" &&
    report.emulatedIOSVersion === "18.0.0" &&
    report.coreDataInitializersPatched &&
    report.stateObjectFieldInjectionPatched;
  if (!report.patchedBundleLoaded) throw new Error("The pinned current-source Web Sim engine or Core Data initializer adapters were not found.");

  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 1,
  });
  page.setDefaultTimeout(45000);
  page.on("pageerror", error => pageErrors.push(String(error)));
  page.on("console", message => {
    const text = message.text();
    if (text.includes("RUNEVERYTHING_PROPERTY_FIELD")) propertyDiagnostics.push(text);
    if (message.type() === "error") consoleErrors.push(text);
  });
  page.on("requestfailed", request => {
    failedRequests.push({ url: request.url(), error: request.failure()?.errorText ?? "unknown" });
  });

  try {
    await page.goto(origin + "/studio/", { waitUntil: "domcontentloaded", timeout: 90000 });
    report.pageLoaded = true;
    const input = page.locator("#file");
    report.fileInputFound = await input.count() > 0;
    if (!report.fileInputFound) throw new Error("Web Sim Studio file picker #file was not found.");
    await input.setInputFiles(ipaPath);
    report.ipaSelected = true;

    await page.waitForFunction(() => {
      const name = document.querySelector("#app-name")?.textContent?.trim().toLowerCase() ?? "";
      const issue = document.querySelector("#issue");
      const shell = document.querySelector("#shell");
      return name.includes("ksign") && (
        (shell && !shell.hidden) ||
        (issue && !issue.hidden)
      );
    }, undefined, { timeout: 180000 });

    report.appName = (await page.locator("#app-name").innerText().catch(() => "")).trim();
    report.shellVisible = await page.locator("#shell").evaluate(el => !el.hidden).catch(() => false);
    report.failureVisible = await page.locator("#issue").evaluate(el => !el.hidden).catch(() => false);
    report.failureText = await page.locator("#failure").innerText().catch(() => "");
    report.loadingVisible = await page.locator("#loading").evaluate(el => !el.hidden).catch(() => null);
    report.viewport = await page.locator("#plane").evaluate(el => {
      const rect = el.getBoundingClientRect();
      return { width: Math.round(rect.width), height: Math.round(rect.height), text: el.innerText };
    }).catch(() => null);

    const plane = page.locator("#plane");
    const planeBox = await plane.boundingBox().catch(() => null);
    if (planeBox && planeBox.width > 80 && planeBox.height > 120 && report.shellVisible && !report.failureVisible) {
      const beforeShot = await plane.screenshot({ animations: "disabled" });
      report.screenshotColors = colorCount(beforeShot);
      const beforeHash = createHash("sha256").update(beforeShot).digest("hex");
      const controls = await plane.locator("button,[role=button],input,select,a").evaluateAll(nodes =>
        nodes.map(node => ({
          tag: node.tagName,
          text: (node.innerText || node.textContent || "").trim().slice(0, 100),
          aria: node.getAttribute("aria-label"),
          disabled: !!node.disabled,
        })).filter(item => !item.disabled)
      );
      report.controls = controls.slice(0, 40);
      const candidate = plane.locator("button:not([disabled]),[role=button]:not([aria-disabled=true]),input:not([disabled]),select:not([disabled]),a").first();
      if (await candidate.count()) {
        report.interactionAttempted = true;
        report.interactionControl = await candidate.evaluate(node => ({
          tag: node.tagName,
          text: (node.innerText || node.textContent || "").trim().slice(0, 100),
          aria: node.getAttribute("aria-label"),
        }));
        await candidate.click({ timeout: 12000 }).catch(error => { report.interactionError = String(error); });
        await page.waitForTimeout(400);
        const afterShot = await plane.screenshot({ animations: "disabled" }).catch(() => null);
        report.interactionVerified = !!afterShot && createHash("sha256").update(afterShot).digest("hex") !== beforeHash;
      } else {
        report.interactionAttempted = false;
      }
    }

    report.canvasElements = await page.locator("#plane canvas, canvas").evaluateAll(nodes => nodes.map((node, index) => {
      const rect = node.getBoundingClientRect();
      return {
        index,
        width: node.width,
        height: node.height,
        visibleWidth: Math.round(rect.width),
        visibleHeight: Math.round(rect.height),
        hidden: rect.width < 2 || rect.height < 2,
      };
    }));
    report.success =
      report.pageLoaded &&
      report.fileInputFound &&
      report.ipaSelected &&
      String(report.appName).toLowerCase().includes("ksign") &&
      report.shellVisible &&
      !report.failureVisible &&
      !report.loadingVisible &&
      report.screenshotColors >= 6 &&
      report.interactionAttempted &&
      report.interactionVerified;
    await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
  } catch (error) {
    report.error = String(error?.stack ?? error);
    await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
  } finally {
    report.pageErrors = [...pageErrors].slice(0, 60);
    report.consoleErrors = [...consoleErrors].slice(0, 80);
    report.propertyDiagnostics = [...propertyDiagnostics].slice(0, 250);
    report.failedRequests = [...failedRequests].slice(0, 80);
    await fs.writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
    await browser.close().catch(() => {});
  }
} catch (error) {
  report.error = String(error?.stack ?? error);
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
} finally {
  await new Promise(resolve => server.close(resolve));
}

console.log(JSON.stringify(report, null, 2));
if (!report.success) process.exitCode = 1;
