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
const targetUrl = process.env.WASMANY_URL ?? "https://wasmany.com/";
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
  visibleText: "",
  canvasElements: [],
  canvasColorCounts: [],
  iframeUrls: [],
  fatalText: null,
  pageErrors,
  consoleErrors,
  failedRequests,
  nonGetRequests: apiMutations,
  success: false,
};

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

  if (report.appDetected) {
    const candidate = page.locator('button,[role="button"],a,[draggable="true"]')
      .filter({ hasText: /Ksign/i }).first();
    if (await candidate.count()) {
      await candidate.click({ timeout: 15000 }).catch(() => {});
      report.appIconClicked = true;
    } else {
      const appNode = page.getByText(/Ksign/i).first();
      await appNode.click({ timeout: 15000 }).catch(() => {});
      report.appIconClicked = true;
    }
  }

  await page.waitForTimeout(90000);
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

  const bodyText = report.visibleText.toLowerCase();
  const fatalPatterns = [
    /unimplemented.{0,80}/i,
    /unsupported.{0,100}/i,
    /panic.{0,100}/i,
    /fatal.{0,100}/i,
    /pc=0x0.{0,100}/i,
    /failed to launch.{0,100}/i,
  ];
  report.fatalText = fatalPatterns.map(pattern => bodyText.match(pattern)?.[0]).filter(Boolean).join(" | ") || null;

  report.success =
    report.urlLoaded &&
    report.appDetected &&
    report.appIconClicked &&
    report.canvasColorCounts.some(item => item.colors >= 6) &&
    !report.fatalText;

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
