#!/usr/bin/env node
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import fs from "node:fs/promises";

const root = process.env.PLAYWRIGHT_ROOT;
const ipaPath = process.env.KSIGN_IPA;
const reportPath = process.env.KSIGN_REPORT ?? "ksign-browser-report.json";
const screenshotPath = process.env.KSIGN_SCREENSHOT ?? "ksign-browser-screen.png";
if (!root || !ipaPath) throw new Error("PLAYWRIGHT_ROOT and KSIGN_IPA are required.");

const require = createRequire(path.join(root, "package.json"));
const { chromium } = require("playwright");
const { PNG } = require("pngjs");

const browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
page.setDefaultTimeout(30000);

const pageErrors = [];
const consoleErrors = [];
page.on("pageerror", error => pageErrors.push(String(error)));
page.on("console", message => {
  if (message.type() === "error") consoleErrors.push(message.text());
});

let report = {
  target: "RunEverything IPA page embedding Web Sim Studio",
  ipa: path.basename(ipaPath),
  wrapperLoaded: false,
  iframeLoaded: false,
  appName: null,
  runtimeShellVisible: false,
  failureVisible: false,
  failureText: null,
  loadingVisible: null,
  viewport: null,
  screenshotColors: 0,
  pageErrors,
  consoleErrors,
};

try {
  const wrapperUrl = pathToFileURL(path.resolve("frontend/ipa-browser.html")).href;
  await page.goto(wrapperUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  report.wrapperLoaded = true;

  await page.waitForFunction(() => {
    const iframe = document.querySelector("#ipa-engine");
    return iframe && iframe.getAttribute("src")?.includes("nearbycoder.github.io/web-sim/studio");
  }, { timeout: 10000 });

  await page.waitForFunction(() => {
    const frames = [...document.querySelectorAll("iframe")];
    return frames.some(frame => {
      try { return frame.contentWindow?.location.href.includes("nearbycoder.github.io/web-sim/studio"); }
      catch { return false; }
    });
  }, { timeout: 90000 }).catch(() => {});

  const engineFrame = page.frames().find(frame => frame.url().startsWith("https://nearbycoder.github.io/web-sim/studio"));
  if (!engineFrame) {
    report.frameUrls = page.frames().map(frame => frame.url());
    throw new Error("The embedded Web Sim Studio frame did not become available. Check frame/CSP or network errors.");
  }
  report.iframeLoaded = true;
  await engineFrame.locator("#file").waitFor({ state: "attached", timeout: 60000 });
  await engineFrame.locator("#file").setInputFiles(ipaPath);

  await engineFrame.waitForFunction(() => {
    const name = document.querySelector("#app-name")?.textContent?.trim().toLowerCase() ?? "";
    const issue = document.querySelector("#issue");
    const shell = document.querySelector("#shell");
    return name.includes("ksign") && (
      (shell && !shell.hidden) ||
      (issue && !issue.hidden)
    );
  }, { timeout: 180000 });

  report.appName = await engineFrame.locator("#app-name").innerText();
  report.runtimeShellVisible = await engineFrame.locator("#shell").evaluate(el => !el.hidden);
  report.failureVisible = await engineFrame.locator("#issue").evaluate(el => !el.hidden);
  report.failureText = await engineFrame.locator("#failure").innerText().catch(() => "");
  report.loadingVisible = await engineFrame.locator("#loading").evaluate(el => !el.hidden);
  report.viewport = await engineFrame.locator("#plane").evaluate(el => {
    const rect = el.getBoundingClientRect();
    return { width: Math.round(rect.width), height: Math.round(rect.height), text: el.innerText };
  });

  const screen = engineFrame.locator("#plane");
  const bounds = await screen.boundingBox();
  if (bounds && bounds.width > 80 && bounds.height > 120 && report.runtimeShellVisible && !report.failureVisible) {
    const pngBytes = await screen.screenshot({ animations: "disabled" });
    await fs.writeFile(screenshotPath, pngBytes);
    const png = PNG.sync.read(pngBytes);
    const colors = new Set();
    const stride = Math.max(1, Math.floor(Math.sqrt((png.width * png.height) / 20000)));
    for (let y = 0; y < png.height; y += stride) {
      for (let x = 0; x < png.width; x += stride) {
        const offset = (y * png.width + x) * 4;
        colors.add(
          (png.data[offset] << 24) |
          (png.data[offset + 1] << 16) |
          (png.data[offset + 2] << 8) |
          png.data[offset + 3]
        );
        if (colors.size >= 8192) break;
      }
      if (colors.size >= 8192) break;
    }
    report.screenshotColors = colors.size;
  }

  report.success =
    report.appName?.toLowerCase().includes("ksign") &&
    report.runtimeShellVisible &&
    !report.failureVisible &&
    !report.loadingVisible &&
    report.screenshotColors >= 5;

  if (!report.success) {
    await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
    throw new Error("KSign did not reach a non-empty rendered browser screen; inspect the report and screenshot.");
  }
} catch (error) {
  report.success = false;
  report.error = String(error?.stack ?? error);
  await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
} finally {
  report.pageErrors = [...pageErrors];
  report.consoleErrors = [...consoleErrors].slice(0, 80);
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
  await browser.close();
}

console.log(JSON.stringify(report, null, 2));
if (!report.success) process.exitCode = 1;
