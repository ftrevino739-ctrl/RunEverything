#!/usr/bin/env node
import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";

const root = process.env.PLAYWRIGHT_ROOT;
const ipaPath = process.env.KSIGN_IPA;
const reportPath = process.env.SILIKE_REPORT ?? "silike-ksign-report.json";
const screenshotPath = process.env.SILIKE_SCREENSHOT ?? "silike-ksign-screen.png";
const targetUrl = process.env.SILIKE_URL ?? "https://run.silike.app/";
const pagesUrl = process.env.RUNEVERYTHING_PAGES_URL ?? "https://ftrevino739-ctrl.github.io/RunEverything/";
if (!root || !ipaPath) throw new Error("PLAYWRIGHT_ROOT and KSIGN_IPA are required.");

const require = createRequire(path.join(root, "package.json"));
const { chromium } = require("playwright");
const { PNG } = require("pngjs");
const browser = await chromium.launch({
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

const pageErrors = [];
const consoleErrors = [];
const failedRequests = [];
const nonGetRequests = [];
const report = {
  target: targetUrl,
  pagesUrl,
  ipa: path.basename(ipaPath),
  pageLoaded: false,
  title: null,
  startButtonClicked: false,
  uploadInputs: [],
  ipaSelected: false,
  installConfirmed: false,
  appDetected: false,
  appName: null,
  appCandidateNodes: [],
  launchTarget: null,
  launchAttempted: false,
  launchClickError: null,
  appScreenIndicators: [],
  appScreenRendered: false,
  runtimeAlive: false,
  runtimeDiagnostics: [],
  visibleTextBeforeLaunch: "",
  visibleTextAfterLaunch: "",
  runtimeErrorText: null,
  canvasesBeforeLaunch: [],
  canvasesAfterLaunch: [],
  canvasChangesAfterLaunch: [],
  iframeProbe: {
    attempted: false,
    parentLoaded: false,
    parentCrossOriginIsolated: false,
    frameLoaded: false,
    frameUrl: null,
    fileInputFound: false,
    ipaSelected: false,
    visibleCanvasCount: 0,
    crossOriginIsolatedError: false,
    iframeRuntimeReady: false,
    failureText: null,
    error: null,
  },
  frameUrls: [],
  nonGetRequests,
  failedRequests,
  pageErrors,
  consoleErrors,
  success: false,
};

function countColors(bytes) {
  const png = PNG.sync.read(bytes);
  const colors = new Set();
  const stride = Math.max(1, Math.floor(Math.sqrt((png.width * png.height) / 16000)));
  for (let y = 0; y < png.height; y += stride) {
    for (let x = 0; x < png.width; x += stride) {
      const p = (y * png.width + x) * 4;
      if (png.data[p + 3] < 8) continue;
      colors.add((png.data[p] << 24) | (png.data[p + 1] << 16) | (png.data[p + 2] << 8) | png.data[p + 3]);
      if (colors.size >= 8192) return { width: png.width, height: png.height, colors: colors.size };
    }
  }
  return { width: png.width, height: png.height, colors: colors.size };
}

async function canvasState(targetPage) {
  const canvases = targetPage.locator("canvas");
  const count = Math.min(await canvases.count(), 12);
  const results = [];
  for (let i = 0; i < count; i++) {
    const canvas = canvases.nth(i);
    const metrics = await canvas.evaluate(node => {
      const rect = node.getBoundingClientRect();
      return {
        width: node.width,
        height: node.height,
        visibleWidth: Math.round(rect.width),
        visibleHeight: Math.round(rect.height),
        hidden: rect.width < 2 || rect.height < 2,
        cls: String(node.className || "").slice(0, 120),
      };
    }).catch(() => null);
    if (!metrics || metrics.hidden || metrics.visibleWidth < 30 || metrics.visibleHeight < 30) {
      results.push({ index: i, ...(metrics ?? {}), skipped: true });
      continue;
    }
    const bytes = await canvas.screenshot({ animations: "disabled" }).catch(() => null);
    results.push(bytes
      ? { index: i, ...metrics, ...countColors(bytes), sha256: createHash("sha256").update(bytes).digest("hex") }
      : { index: i, ...metrics, error: "screenshot failed" });
  }
  return results;
}

function changedCanvas(before, after) {
  const prior = new Map(before.filter(item => item.sha256).map(item => [item.index, item.sha256]));
  return after.filter(item => item.sha256 && prior.has(item.index) && prior.get(item.index) !== item.sha256)
    .map(item => item.index);
}

async function installIpa(targetPage) {
  const inputs = targetPage.locator('input[type="file"]');
  const count = await inputs.count();
  const descriptors = await inputs.evaluateAll(nodes => nodes.map((node, index) => ({
    index,
    accept: node.getAttribute("accept"),
    multiple: node.multiple,
    hidden: !!(node.offsetWidth === 0 && node.offsetHeight === 0),
  })));
  if (!count) throw new Error("No IPA file input was exposed by SiLike.");
  const chosen = descriptors.find(item => /\.ipa/i.test(item.accept ?? ""))?.index ?? 0;
  await inputs.nth(chosen).setInputFiles(ipaPath);
  return descriptors;
}

async function inspectKsignNodes(targetPage) {
  return targetPage.locator("body").evaluate(body => {
    const leaves = Array.from(body.querySelectorAll("*")).filter(node =>
      node.children.length === 0 &&
      (node.textContent || "").trim().toLowerCase() === "ksign" &&
      node.getClientRects().length > 0
    );
    return leaves.slice(0, 20).map((node, index) => {
      let clickTarget = node;
      const chain = [];
      for (let current = node; current && current !== body; current = current.parentElement) {
        const rect = current.getBoundingClientRect();
        const role = current.getAttribute("role");
        const tag = current.tagName;
        const cls = String(current.className || "").slice(0, 140);
        chain.push({
          tag,
          role,
          cls,
          aria: current.getAttribute("aria-label"),
          title: current.getAttribute("title"),
          tabIndex: current.getAttribute("tabindex"),
          text: (current.innerText || current.textContent || "").trim().slice(0, 180),
          rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
        });
        const clickable = ["BUTTON", "A"].includes(tag) ||
          role === "button" ||
          current.hasAttribute("tabindex") ||
          typeof current.onclick === "function" ||
          /app[-_ ]?(icon|tile|item)|desktop[-_ ]?icon|launcher/i.test(cls);
        if (clickable && rect.width > 2 && rect.height > 2) clickTarget = current;
      }
      node.setAttribute("data-runeverything-ksign-leaf", String(index));
      clickTarget.setAttribute("data-runeverything-ksign-target", String(index));
      return {
        index,
        targetTag: clickTarget.tagName,
        targetClass: String(clickTarget.className || "").slice(0, 160),
        chain,
      };
    });
  });
}

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  page.setDefaultTimeout(45000);
  page.on("pageerror", error => pageErrors.push({ page: "silike", error: String(error) }));
  page.on("console", message => {
    if (message.type() === "error") consoleErrors.push({ page: "silike", text: message.text() });
  });
  page.on("requestfailed", request => failedRequests.push({
    page: "silike",
    url: request.url(),
    error: request.failure()?.errorText ?? "unknown",
  }));
  page.on("request", request => {
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) {
      nonGetRequests.push({ page: "silike", method: request.method(), url: request.url() });
    }
  });

  await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 90000 });
  report.pageLoaded = true;
  report.title = await page.title();
  await page.waitForTimeout(10000);

  const start = page.getByRole("button", { name: /^start$/i }).first();
  if (await start.count() && await start.isVisible().catch(() => false)) {
    await start.click();
    report.startButtonClicked = true;
    await page.waitForTimeout(3000);
  }

  report.uploadInputs = await installIpa(page);
  report.ipaSelected = true;
  await page.getByText(/App installed/i).first().waitFor({ state: "visible", timeout: 90000 })
    .then(() => { report.installConfirmed = true; })
    .catch(() => {});
  await page.waitForTimeout(5000);

  report.visibleTextBeforeLaunch = (await page.locator("body").innerText().catch(() => ""))
    .replace(/\s+/g, " ").slice(0, 8000);
  report.canvasesBeforeLaunch = await canvasState(page);
  report.appCandidateNodes = await inspectKsignNodes(page);
  report.appDetected = report.appCandidateNodes.length > 0;
  report.appName = report.appDetected ? "Ksign" : null;

  if (report.appDetected) {
    const candidate = report.appCandidateNodes[0];
    report.launchTarget = candidate;
    const launchLocator = page.locator('[data-runeverything-ksign-target="' + candidate.index + '"]').first();
    try {
      await launchLocator.click({ force: true, timeout: 15000 });
      report.launchAttempted = true;
    } catch (error) {
      report.launchClickError = String(error);
    }
  }

  await page.waitForTimeout(20000);
  report.visibleTextAfterLaunch = (await page.locator("body").innerText().catch(() => ""))
    .replace(/\s+/g, " ").slice(0, 10000);
  report.canvasesAfterLaunch = await canvasState(page);
  report.canvasChangesAfterLaunch = changedCanvas(report.canvasesBeforeLaunch, report.canvasesAfterLaunch);
  const screenLabels = ["Files", "Sources", "Library", "Settings", "App Store", "Downloads"];
  const afterLower = report.visibleTextAfterLaunch.toLowerCase();
  report.appScreenIndicators = screenLabels.filter(label => afterLower.includes(label.toLowerCase()));
  report.appScreenRendered = report.launchAttempted &&
    report.canvasChangesAfterLaunch.length > 0 &&
    report.canvasesAfterLaunch.some(item => !item.hidden && item.colors >= 6);

  const errorNodes = await page.locator("body *").evaluateAll(nodes => nodes
    .filter(node => {
      const text = (node.innerText || node.textContent || "").trim();
      return text && /runtime error|unimplemented|unsupported|crash|fatal|exception|failed to launch/i.test(text) &&
        node.children.length < 4;
    })
    .slice(0, 30)
    .map(node => ({
      tag: node.tagName,
      cls: String(node.className || "").slice(0, 160),
      text: (node.innerText || node.textContent || "").trim().slice(0, 2000),
      title: node.getAttribute("title"),
      aria: node.getAttribute("aria-label"),
    }))
  );
  const runtimeDiagnosticText = [
    report.visibleTextAfterLaunch,
    ...consoleErrors.filter(item => item.page === "silike").map(item => item.text),
    ...pageErrors.filter(item => item.page === "silike").map(item => item.error),
  ].join(String.fromCharCode(10));
  const fatalPatterns = [
    /Runtime exited/i,
    /NEO_DARWIN_/i,
    /Unimplemented iOS import/i,
    /CallObjC guest error/i,
    /segmentation fault/i,
    /memory fault/i,
  ];
  const diagnosticLines = runtimeDiagnosticText.split(String.fromCharCode(10));
  report.runtimeDiagnostics = [...new Set(
    fatalPatterns.flatMap(pattern => diagnosticLines.filter(line => pattern.test(line)))
  )].slice(0, 80);
  report.runtimeErrorText = report.runtimeDiagnostics.length
    ? report.runtimeDiagnostics.join(String.fromCharCode(10)).slice(0, 10000)
    : (errorNodes.length ? errorNodes : null);
  report.runtimeAlive = !report.runtimeErrorText;
  report.appScreenRendered = report.appScreenRendered && report.runtimeAlive;
  report.frameUrls = page.frames().map(frame => frame.url());
  await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});

  // Verify iframe embedding from the live GitHub Pages origin, not a local server.
  const embed = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  embed.setDefaultTimeout(45000);
  embed.on("pageerror", error => pageErrors.push({ page: "embed", error: String(error) }));
  embed.on("console", message => {
    if (message.type() === "error") consoleErrors.push({ page: "embed", text: message.text() });
  });
  embed.on("requestfailed", request => failedRequests.push({
    page: "embed",
    url: request.url(),
    error: request.failure()?.errorText ?? "unknown",
  }));
  try {
    report.iframeProbe.attempted = true;
    await embed.goto(pagesUrl, { waitUntil: "domcontentloaded", timeout: 90000 });
    report.iframeProbe.parentLoaded = true;
    report.iframeProbe.parentCrossOriginIsolated = await embed.evaluate(() => window.crossOriginIsolated)
      .catch(() => false);
    await embed.evaluate(url => {
      const frame = document.createElement("iframe");
      frame.id = "silike-probe";
      frame.title = "SiLike browser runtime";
      frame.src = url;
      Object.assign(frame.style, {
        position: "fixed",
        inset: "0",
        width: "100vw",
        height: "100vh",
        border: "0",
        zIndex: "2147483647",
        background: "#101522",
      });
      document.body.appendChild(frame);
    }, targetUrl);
    await embed.waitForTimeout(20000);
    const frame = embed.frames().find(item => item.url().startsWith(new URL(targetUrl).origin));
    report.iframeProbe.frameLoaded = !!frame;
    report.iframeProbe.frameUrl = frame?.url() ??
      embed.frames().map(item => item.url()).find(url => url !== "about:blank") ?? null;
    if (frame) {
      const fileInput = frame.locator('input[type="file"][accept=".ipa"]').first();
      report.iframeProbe.fileInputFound = await fileInput.count() > 0;
      if (report.iframeProbe.fileInputFound) {
        await fileInput.setInputFiles(ipaPath);
        report.iframeProbe.ipaSelected = true;
        await embed.waitForTimeout(30000);
        report.iframeProbe.visibleCanvasCount = await frame.locator("canvas").evaluateAll(nodes =>
          nodes.filter(node => {
            const rect = node.getBoundingClientRect();
            return rect.width >= 30 && rect.height >= 30;
          }).length
        ).catch(() => 0);
        report.iframeProbe.failureText = (await frame.locator("body").innerText().catch(() => ""))
          .replaceAll(String.fromCharCode(10), " ").replaceAll(String.fromCharCode(13), " ").slice(0, 3000);
        const embedDiagnostics = [
          report.iframeProbe.failureText,
          ...consoleErrors.filter(item => item.page === "embed").map(item => item.text),
          ...pageErrors.filter(item => item.page === "embed").map(item => item.error),
        ].join(String.fromCharCode(10));
        report.iframeProbe.crossOriginIsolatedError = /cross-origin isolated page/i.test(embedDiagnostics);
        report.iframeProbe.iframeRuntimeReady =
          report.iframeProbe.fileInputFound &&
          report.iframeProbe.ipaSelected &&
          report.iframeProbe.visibleCanvasCount > 0 &&
          !report.iframeProbe.crossOriginIsolatedError;
      }
    }
  } catch (error) {
    report.iframeProbe.error = String(error?.stack ?? error);
  }
  await embed.screenshot({ path: screenshotPath.replace(/\.png$/i, "-iframe.png"), fullPage: true }).catch(() => {});
  await embed.close();
  await page.close();
} catch (error) {
  report.error = String(error?.stack ?? error);
} finally {
  report.success = report.ipaSelected &&
    report.installConfirmed &&
    report.appDetected &&
    report.launchAttempted &&
    report.appScreenRendered &&
    report.runtimeAlive &&
    report.iframeProbe.iframeRuntimeReady &&
    !report.runtimeErrorText;
  report.nonGetRequests = [...nonGetRequests].slice(0, 120);
  report.failedRequests = [...failedRequests].slice(0, 120);
  report.pageErrors = [...pageErrors].slice(0, 80);
  report.consoleErrors = [...consoleErrors].slice(0, 120);
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
  await browser.close();
}

console.log(JSON.stringify(report, null, 2));
if (!report.success || !report.iframeProbe.iframeRuntimeReady) process.exitCode = 1;
