#!/usr/bin/env node
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import fs from "node:fs/promises";
import crypto from "node:crypto";

const root = process.env.PLAYWRIGHT_ROOT;
const ipaPath = process.env.KSIGN_IPA;
const reportPath = process.env.WASMANY_REPORT ?? "wasmany-ksign-report.json";
const screenshotPath = process.env.WASMANY_SCREENSHOT ?? "wasmany-ksign-screen.png";
const targetUrl = process.env.WASMANY_URL ?? "https://wasmany.felix021.com/";
if (!root || !ipaPath) throw new Error("PLAYWRIGHT_ROOT and KSIGN_IPA are required.");

const require = createRequire(path.join(root, "package.json"));
const { chromium } = require("playwright");
const { PNG } = require("pngjs");
const browser = await chromium.launch({
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
const page = await browser.newPage({
  viewport: { width: 1600, height: 1000 },
  deviceScaleFactor: 1,
});
page.setDefaultTimeout(45000);

const pageErrors = [];
const consoleErrors = [];
const failedRequests = [];
const apiMutations = [];
page.on("pageerror", error => pageErrors.push(String(error)));
page.on("console", message => {
  if (message.type() === "error") consoleErrors.push(message.text());
});
page.on("requestfailed", request => {
  failedRequests.push({ url: request.url(), error: request.failure()?.errorText ?? "unknown" });
});
page.on("request", request => {
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) {
    apiMutations.push({ method: request.method(), url: request.url() });
  }
});

const report = {
  target: targetUrl,
  ipa: path.basename(ipaPath),
  urlLoaded: false,
  title: null,
  uploadInputs: [],
  installButton: null,
  appDetected: false,
  appName: null,
  appIconClicked: false,
  visibleTextBeforeLaunch: "",
  visibleText: "",
  canvasStateBeforeLaunch: [],
  canvasStateAfterLaunch: [],
  canvasChangesAfterLaunch: [],
  canvasElements: [],
  canvasColorCounts: [],
  iframeUrls: [],
  runtimeAlive: false,
  runtimeDiagnostics: [],
  issueReportText: null,
  issueReportButtonFound: false,
  appWindowErrorText: null,
  launchButtonSelector: null,
  fatalText: null,
  iframeProbe: {
    attempted: false,
    parentLoaded: false,
    parentCrossOriginIsolated: false,
    frameLoaded: false,
    frameCrossOriginIsolated: false,
    frameUrl: null,
    fileInputFound: false,
    ipaSelected: false,
    visibleCanvasCount: 0,
    error: null,
  },
  pageErrors,
  consoleErrors,
  failedRequests,
  nonGetRequests: apiMutations,
  success: false,
};

async function captureCanvasState(targetPage) {
  const canvases = targetPage.locator("canvas");
  const count = Math.min(await canvases.count(), 12);
  const states = [];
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
      };
    }).catch(() => null);
    if (!metrics || metrics.hidden || metrics.visibleWidth < 30 || metrics.visibleHeight < 30) {
      states.push({ index: i, ...(metrics ?? {}), skipped: true });
      continue;
    }
    const image = await canvas.screenshot({ animations: "disabled" }).catch(() => null);
    states.push(image ? {
      index: i,
      ...metrics,
      sha256: crypto.createHash("sha256").update(image).digest("hex"),
      ...countColors(image),
    } : { index: i, ...metrics, error: "canvas screenshot failed" });
  }
  return states;
}

function changedCanvasState(before, after) {
  const previous = new Map(before.filter(item => item.sha256).map(item => [item.index, item.sha256]));
  return after.filter(item => item.sha256 && previous.has(item.index) && previous.get(item.index) !== item.sha256)
    .map(item => item.index);
}

function countColors(bytes) {
  const png = PNG.sync.read(bytes);
  const colors = new Set();
  const stride = Math.max(1, Math.floor(Math.sqrt((png.width * png.height) / 16000)));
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
      if (colors.size >= 8192) return { width: png.width, height: png.height, colors: colors.size };
    }
  }
  return { width: png.width, height: png.height, colors: colors.size };
}

try {
  await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 90000 });
  report.urlLoaded = true;
  report.title = await page.title();
  await page.waitForTimeout(12000);

  const inputs = page.locator('input[type="file"]');
  let inputCount = await inputs.count();
  report.uploadInputs = await inputs.evaluateAll(nodes => nodes.map((node, index) => ({
    index,
    accept: node.getAttribute("accept"),
    multiple: node.multiple,
    hidden: !!(node.offsetWidth === 0 && node.offsetHeight === 0),
  })));

  if (inputCount === 0) {
    const install = page.getByRole("button", { name: /安装应用|install app|add app/i }).first();
    if (await install.count()) {
      report.installButton = (await install.innerText()).trim();
      await install.click();
      await page.waitForTimeout(1000);
      inputCount = await inputs.count();
    }
  }
  if (inputCount === 0) {
    const buttons = await page.locator("button").evaluateAll(nodes =>
      nodes.map(n => (n.innerText || n.getAttribute("aria-label") || "").trim()).filter(Boolean).slice(0, 120)
    );
    throw new Error("No IPA file input found. Buttons=" + JSON.stringify(buttons));
  }

  let chosen = 0;
  for (let i = 0; i < report.uploadInputs.length; i++) {
    if (/\.ipa/i.test(report.uploadInputs[i].accept ?? "")) { chosen = report.uploadInputs[i].index; break; }
  }
  await inputs.nth(chosen).setInputFiles(ipaPath);

  try {
    await page.getByText(/Ksign/i).first().waitFor({ state: "visible", timeout: 180000 });
    report.appDetected = true;
    report.appName = (await page.getByText(/Ksign/i).first().innerText()).trim().slice(0, 160);
  } catch {}

  report.visibleTextBeforeLaunch = (await page.locator("body").innerText().catch(() => ""))
    .replace(/\s+/g, " ").slice(0, 5000);
  report.canvasStateBeforeLaunch = await captureCanvasState(page);

  if (report.appDetected) {
    // WasmAny exposes the installed app as a desktop icon. Prefer its exact
    // title attribute; text filtering can accidentally hit the app's error window.
    const selectors = [
      'button.os-desk-app-icon[title="Ksign"]',
      'button[title="Ksign"]',
      '[aria-label="Ksign"]',
    ];
    for (const selector of selectors) {
      const candidate = page.locator(selector).first();
      if (await candidate.count()) {
        report.launchButtonSelector = selector;
        try {
          await candidate.click({ timeout: 15000 });
          report.appIconClicked = true;
        } catch (error) {
          report.launchClickError = String(error);
        }
        break;
      }
    }
    if (!report.launchButtonSelector) {
      const appNode = page.getByText(/^Ksign$/i).first();
      try {
        await appNode.click({ timeout: 15000 });
        report.appIconClicked = true;
      } catch (error) {
        report.launchClickError = String(error);
      }
    }
  }

  await page.waitForTimeout(45000);
  report.canvasStateAfterLaunch = await captureCanvasState(page);
  report.canvasChangesAfterLaunch = changedCanvasState(
    report.canvasStateBeforeLaunch,
    report.canvasStateAfterLaunch
  );
  report.visibleText = (await page.locator("body").innerText().catch(() => ""))
    .replace(/\s+/g, " ").slice(0, 7000);
  report.iframeUrls = page.frames().map(frame => frame.url());

  report.canvasElements = await page.locator("canvas").evaluateAll(nodes => nodes.map((node, index) => {
    const rect = node.getBoundingClientRect();
    return {
      index,
      width: node.width,
      height: node.height,
      visibleWidth: Math.round(rect.width),
      visibleHeight: Math.round(rect.height),
      hidden: !!(rect.width < 2 || rect.height < 2),
      aria: node.getAttribute("aria-label"),
      cls: String(node.className || "").slice(0, 120),
    };
  }));

  const canvases = page.locator("canvas");
  for (let i = 0; i < Math.min(await canvases.count(), 12); i++) {
    const canvas = canvases.nth(i);
    const box = await canvas.boundingBox().catch(() => null);
    if (!box || box.width < 30 || box.height < 30) {
      report.canvasColorCounts.push({ index: i, skipped: true });
      continue;
    }
    const shot = await canvas.screenshot({ animations: "disabled" }).catch(() => null);
    report.canvasColorCounts.push(shot ? { index: i, ...countColors(shot) } : { index: i, error: "screenshot failed" });
  }

  // Capture the app's own copyable crash report before leaving the runtime tab.
  // This can include the underlying ARM64 trap/PC that the compact modal omits.
  try {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: new URL(targetUrl).origin,
    });
    report.diagnosticButtons = await page.locator("button").evaluateAll(nodes => nodes
      .map((node, index) => ({
        index,
        text: (node.innerText || node.textContent || "").replace(/\\s+/g, " ").trim(),
        cls: String(node.className || ""),
        title: node.getAttribute("title"),
        aria: node.getAttribute("aria-label"),
        html: node.outerHTML.slice(0, 700),
      }))
      .filter(item => /report issue|copy|diagnostic|diag|报告|诊断/i.test(
        item.text + " " + item.title + " " + item.aria
      ))
      .slice(0, 40));
    const issueButton = page.locator("button").filter({
      hasText: /Copy\\s*&\\s*Report Issue|复制日志并提 Issue|一键复制诊断日志并提交 Issue/i,
    }).first();
    report.issueReportButtonFound = await issueButton.count() > 0;
    if (report.issueReportButtonFound) {
      report.issueReportButtonHtml = await issueButton.evaluate(node => node.outerHTML.slice(0, 1200));
      await issueButton.click({ timeout: 10000, force: true });
      await page.waitForTimeout(350);
      report.issueReportText = await page.evaluate(() => navigator.clipboard.readText())
        .catch(error => "Clipboard read failed: " + String(error));
    } else {
      report.issueReportText = "No button matched; inspect diagnosticButtons.";
    }
  } catch (error) {
    report.issueReportText = "Issue-report capture failed: " + String(error);
  }

  // Limit diagnostics to the actual runtime failure, not unrelated guide copy.
  const diagnosticText = [
    report.visibleText,
    report.issueReportText ?? "",
    ...consoleErrors,
    ...pageErrors,
  ].join(String.fromCharCode(10));
  const fatalPatterns = [
    /Runtime exited(?:\\s*\\([^)]*\\))?/i,
    /NEO_DARWIN_[^\\r\\n]{0,350}/i,
    /CallObjC guest error[^\\r\\n]{0,350}/i,
    /Unimplemented[^\\r\\n]{0,350}/i,
    /Unsupported[^\\r\\n]{0,350}/i,
    /panic[^\\r\\n]{0,200}/i,
    /PC=0x0[^\\r\\n]{0,200}/i,
    /failed to launch[^\\r\\n]{0,200}/i,
    /memory fault[^\\r\\n]{0,200}/i,
  ];
  report.runtimeDiagnostics = [...new Set(
    fatalPatterns.flatMap(pattern => [...diagnosticText.matchAll(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g"))]
      .map(match => match[0].slice(0, 500)))
  )].slice(0, 100);
  report.fatalText = report.runtimeDiagnostics.join(String.fromCharCode(10)) || null;
  report.appWindowErrorText = report.runtimeDiagnostics.find(text => /CallObjC|Runtime exited|NEO_DARWIN|Unimplemented/i.test(text)) ?? null;
  report.runtimeAlive = !report.fatalText;
  report.visibleCanvasAfterLaunch = report.canvasStateAfterLaunch.some(item =>
    !item.hidden && item.colors >= 6
  );

  // Check whether WasmAny can be embedded from the real RunEverything Pages origin.
  const parent = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  parent.setDefaultTimeout(45000);
  parent.on("console", message => {
    if (message.type() === "error") consoleErrors.push("[iframe] " + message.text());
  });
  parent.on("pageerror", error => pageErrors.push("[iframe] " + String(error)));
  try {
    report.iframeProbe.attempted = true;
    await parent.goto(
      process.env.RUNEVERYTHING_PAGES_URL ?? "https://ftrevino739-ctrl.github.io/RunEverything/",
      { waitUntil: "domcontentloaded", timeout: 90000 }
    );
    report.iframeProbe.parentLoaded = true;
    report.iframeProbe.parentCrossOriginIsolated = await parent.evaluate(() => window.crossOriginIsolated)
      .catch(() => false);
    await parent.evaluate(url => {
      const frame = document.createElement("iframe");
      frame.src = url;
      frame.title = "WasmAny runtime probe";
      Object.assign(frame.style, {
        position: "fixed",
        inset: "0",
        width: "100vw",
        height: "100vh",
        border: "0",
        zIndex: "2147483647",
      });
      document.body.appendChild(frame);
    }, targetUrl);
    await parent.waitForTimeout(15000);
    const frame = parent.frames().find(item => item.url().startsWith(new URL(targetUrl).origin));
    report.iframeProbe.frameLoaded = !!frame;
    report.iframeProbe.frameUrl = frame?.url() ?? null;
    if (frame) {
      report.iframeProbe.frameCrossOriginIsolated = await frame.evaluate(() => window.crossOriginIsolated)
        .catch(() => false);
      const input = frame.locator('input[type="file"]').first();
      report.iframeProbe.fileInputFound = await input.count() > 0;
      if (report.iframeProbe.fileInputFound) {
        await input.setInputFiles(ipaPath);
        report.iframeProbe.ipaSelected = true;
        await parent.waitForTimeout(30000);
        report.iframeProbe.visibleCanvasCount = await frame.locator("canvas").evaluateAll(nodes =>
          nodes.filter(node => {
            const rect = node.getBoundingClientRect();
            return rect.width >= 30 && rect.height >= 30;
          }).length
        ).catch(() => 0);
      }
    }
  } catch (error) {
    report.iframeProbe.error = String(error?.stack ?? error);
  }
  await parent.close();

  report.success =
    report.urlLoaded &&
    report.appDetected &&
    report.appIconClicked &&
    report.canvasChangesAfterLaunch.length > 0 &&
    report.visibleCanvasAfterLaunch &&
    report.runtimeAlive &&
    !report.iframeProbe.error &&
    report.iframeProbe.frameLoaded &&
    report.iframeProbe.fileInputFound &&
    report.iframeProbe.ipaSelected &&
    report.iframeProbe.visibleCanvasCount > 0 &&
    report.iframeProbe.frameCrossOriginIsolated;

  await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
} catch (error) {
  report.error = String(error?.stack ?? error);
  await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
} finally {
  report.pageErrors = [...pageErrors].slice(0, 50);
  report.consoleErrors = [...consoleErrors].slice(0, 80);
  report.failedRequests = [...failedRequests].slice(0, 80);
  report.nonGetRequests = [...apiMutations].slice(0, 80);
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
  await browser.close();
}
console.log(JSON.stringify(report, null, 2));
if (!report.success) process.exitCode = 1;
