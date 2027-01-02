#!/usr/bin/env node
import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs/promises";

const root = process.env.PLAYWRIGHT_ROOT;
const ipaPath = process.env.KSIGN_IPA;
const reportPath = process.env.SILIKE_REPORT ?? "silike-ksign-report.json";
const screenshotPath = process.env.SILIKE_SCREENSHOT ?? "silike-ksign-screen.png";
const targetUrl = process.env.SILIKE_URL ?? "https://run.silike.app/";
if (!root || !ipaPath) throw new Error("PLAYWRIGHT_ROOT and KSIGN_IPA are required.");

const require = createRequire(path.join(root, "package.json"));
const { chromium } = require("playwright");
const { PNG } = require("pngjs");
const browser = await chromium.launch({
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
page.setDefaultTimeout(45000);

const pageErrors = [];
const consoleErrors = [];
const failedRequests = [];
const nonGetRequests = [];
page.on("pageerror", error => pageErrors.push(String(error)));
page.on("console", message => {
  if (message.type() === "error") consoleErrors.push(message.text());
});
page.on("requestfailed", request => failedRequests.push({
  url: request.url(),
  error: request.failure()?.errorText ?? "unknown",
}));
page.on("request", request => {
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) {
    nonGetRequests.push({ method: request.method(), url: request.url() });
  }
});

const report = {
  target: targetUrl,
  ipa: path.basename(ipaPath),
  pageLoaded: false,
  title: null,
  startButtonClicked: false,
  uploadInputs: [],
  ipaSelected: false,
  appDetected: false,
  appName: null,
  visibleText: "",
  runtimeErrorText: null,
  canvases: [],
  canvasColorCounts: [],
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

try {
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

  const inputs = page.locator('input[type="file"]');
  const inputCount = await inputs.count();
  report.uploadInputs = await inputs.evaluateAll(nodes => nodes.map((node, index) => ({
    index,
    accept: node.getAttribute("accept"),
    multiple: node.multiple,
    hidden: !!(node.offsetWidth === 0 && node.offsetHeight === 0),
  })));
  if (!inputCount) {
    const controls = await page.locator("button").evaluateAll(nodes =>
      nodes.map(node => (node.innerText || node.getAttribute("aria-label") || "").trim()).filter(Boolean)
    );
    throw new Error("SiLike did not expose an IPA file input. Buttons=" + JSON.stringify(controls));
  }

  let chosen = 0;
  const ipaInput = report.uploadInputs.find(item => /\.ipa/i.test(item.accept ?? ""));
  if (ipaInput) chosen = ipaInput.index;
  await inputs.nth(chosen).setInputFiles(ipaPath);
  report.ipaSelected = true;

  await page.waitForTimeout(120000);
  report.visibleText = (await page.locator("body").innerText().catch(() => ""))
    .replace(/\s+/g, " ").slice(0, 8000);
  report.frameUrls = page.frames().map(frame => frame.url());

  const ksign = page.getByText(/Ksign/i).first();
  report.appDetected = await ksign.isVisible().catch(() => false);
  if (report.appDetected) {
    report.appName = (await ksign.innerText().catch(() => "")).trim().slice(0, 200);
  }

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
  report.runtimeErrorText = errorNodes.length ? errorNodes : null;

  report.canvases = await page.locator("canvas").evaluateAll(nodes => nodes.map((node, index) => {
    const rect = node.getBoundingClientRect();
    return {
      index,
      width: node.width,
      height: node.height,
      visibleWidth: Math.round(rect.width),
      visibleHeight: Math.round(rect.height),
      hidden: rect.width < 2 || rect.height < 2,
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
    const bytes = await canvas.screenshot({ animations: "disabled" }).catch(() => null);
    report.canvasColorCounts.push(bytes ? { index: i, ...countColors(bytes) } : { index: i, error: "screenshot failed" });
  }

  const visibleCanvases = report.canvasColorCounts.filter(item => item.colors >= 6);
  report.success = report.ipaSelected && report.appDetected && visibleCanvases.length > 0 &&
    !report.runtimeErrorText;
  await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
} catch (error) {
  report.error = String(error?.stack ?? error);
  await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
} finally {
  report.nonGetRequests = [...nonGetRequests].slice(0, 100);
  report.failedRequests = [...failedRequests].slice(0, 100);
  report.pageErrors = [...pageErrors].slice(0, 60);
  report.consoleErrors = [...consoleErrors].slice(0, 100);
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
  await browser.close();
}
console.log(JSON.stringify(report, null, 2));
if (!report.success) process.exitCode = 1;
