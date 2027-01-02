#!/usr/bin/env node
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WEBSIM_PAGES_COMMIT = "188f4605bbe0eda33e73aaa0a82127b8e4e737c0";
export const IOS_AVAILABILITY_VERSION = Object.freeze([18, 0, 0]);
const NEEDLE = 'dispatch(Q){throw new Error("Unimplemented iOS import "+Q)}';

export function isIOSPlatformVersionAtLeast(platform, major, minor, subminor) {
  if (Number(platform) !== 2) return 0; // Mach-O PLATFORM_IOS
  const requested = [major, minor, subminor].map(value => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
  });
  for (let i = 0; i < IOS_AVAILABILITY_VERSION.length; i++) {
    if (IOS_AVAILABILITY_VERSION[i] > requested[i]) return 1;
    if (IOS_AVAILABILITY_VERSION[i] < requested[i]) return 0;
  }
  return 1;
}

export function patchWebSimIOSWorker(source) {
  const count = source.split(NEEDLE).length - 1;
  if (count !== 1) {
    throw new Error("Pinned Web Sim iOS worker changed: expected one base import dispatcher, found " + count);
  }
  const replacement = [
    "dispatch(Q){",
    'if(Q==="___isPlatformVersionAtLeast"){',
    "const p=Number(this.x(0)),major=Number(this.x(1)),minor=Number(this.x(2)),subminor=Number(this.x(3));",
    "const current=[18,0,0],requested=[major,minor,subminor].map(v=>Number.isFinite(v)?Math.max(0,Math.trunc(v)):0);",
    "let available=0;",
    "if(p===2){available=1;for(let i=0;i<3;i++){if(current[i]>requested[i])break;if(current[i]<requested[i]){available=0;break;}}}",
    "this.reg(0,available);return;",
    "}",
    'throw new Error("Unimplemented iOS import "+Q)',
    "}"
  ].join("");
  return source.replace(NEEDLE, replacement);
}

async function prepare(sourceRoot, outputRoot) {
  const source = path.resolve(sourceRoot);
  const output = path.resolve(outputRoot);
  const required = [
    "studio/index.html",
    "studio/ui/ios-worker.js",
    "studio/ui/ios.wasm",
    "studio/ui/unicorn_aarch64.js",
    "studio/ui/import-worker.js",
    "studio/ui/lzfse.wasm",
    "studio/ui/studio-K24D54TF.js",
    "fonts/inter.woff2",
    "mark.svg",
    "notices.txt",
  ];
  for (const relative of required) {
    await readFile(path.join(source, relative));
  }

  await mkdir(output, { recursive: true });
  await cp(path.join(source, "studio"), path.join(output, "studio"), { recursive: true, force: true });
  await cp(path.join(source, "fonts"), path.join(output, "fonts"), { recursive: true, force: true });
  await cp(path.join(source, "mark.svg"), path.join(output, "mark.svg"), { force: true });
  await cp(path.join(source, "notices.txt"), path.join(output, "notices.txt"), { force: true });

  const workerPath = path.join(output, "studio/ui/ios-worker.js");
  const worker = await readFile(workerPath, "utf8");
  const patched = patchWebSimIOSWorker(worker);
  await writeFile(workerPath, patched, "utf8");

  const manifest = {
    engine: "Web Sim Studio",
    sourceRepository: "https://github.com/nearbycoder/web-sim",
    sourceRef: WEBSIM_PAGES_COMMIT,
    sourceBranch: "gh-pages",
    sourceStudioPath: "studio/",
    sourceLicense: "MIT; see notices.txt for bundled third-party licenses",
    availabilityShim: {
      symbol: "___isPlatformVersionAtLeast",
      platform: "iOS",
      machOPlatformId: 2,
      emulatedVersion: IOS_AVAILABILITY_VERSION.join("."),
      behavior: "returns 1 only when the requested iOS version is at most the emulated iOS 18.0.0 version",
    },
  };
  await writeFile(path.join(output, "ENGINE-MANIFEST.json"), JSON.stringify(manifest, null, 2) + "\n");
  await writeFile(path.join(output, "index.html"), [
    "<!doctype html>",
    '<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta http-equiv="refresh" content="0;url=studio/">',
    '<title>RunEverything IPA Engine</title>',
    '<a href="studio/">Open RunEverything IPA engine</a></html>',
    "",
  ].join("\n"));
  return { output, workerBytes: Buffer.byteLength(patched), manifest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [sourceRoot, outputRoot] = process.argv.slice(2);
  if (!sourceRoot || !outputRoot) {
    throw new Error("Usage: node scripts/prepare-ipa-websim-engine.mjs <web-sim-gh-pages-root> <output-directory>");
  }
  const result = await prepare(sourceRoot, outputRoot);
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}
