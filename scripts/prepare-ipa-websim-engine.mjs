#!/usr/bin/env node
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WEBSIM_SOURCE_COMMIT = "238b71f40ce336911d0213efa69900cc747e2987";
export const IOS_AVAILABILITY_VERSION = Object.freeze([18, 0, 0]);

const CPU_NEEDLE = "  dispatch(name) {throw new Error('Unimplemented iOS import '+name)}";
const SWIFTDATA_NEEDLE = [
  "export function swiftDataMessage(g, obj, nameOrSelector, maybeSelector) {",
  "  const explicit = typeof maybeSelector === 'string'",
  "  const name = explicit ? nameOrSelector : g.objName(obj)",
  "  return isSwiftDataClass(name) && call(oil.message, g, obj, name, explicit ? maybeSelector : nameOrSelector)",
  "}",
].join("\n");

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

export function patchWebSimCPU(source) {
  const count = source.split(CPU_NEEDLE).length - 1;
  if (count !== 1) {
    throw new Error("Pinned Web Sim ARM64 dispatcher changed: expected one base dispatcher, found " + count);
  }
  const replacement = [
    "  dispatch(name) {",
    "    if (name === '___isPlatformVersionAtLeast') {",
    "      const platform = Number(this.x(0));",
    "      const requested = [1, 2, 3].map(index => {",
    "        const value = Number(this.x(index));",
    "        return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;",
    "      });",
    "      const current = [18, 0, 0];",
    "      let available = 0;",
    "      if (platform === 2) {",
    "        available = 1;",
    "        for (let i = 0; i < 3; i++) {",
    "          if (current[i] > requested[i]) break;",
    "          if (current[i] < requested[i]) { available = 0; break; }",
    "        }",
    "      }",
    "      this.reg(0, available);",
    "      return;",
    "    }",
    "    throw new Error('Unimplemented iOS import ' + name);",
    "  }",
  ].join("\n");
  return source.replace(CPU_NEEDLE, replacement);
}

export function patchWebSimFieldDiagnostics(source) {
  const needle = [
    "  select_property:i=>{",
    "    const ref=context.ref=guest.typeName(context.fields[i].type)",
    "    const kind=ref.fieldKind??=views.field_kind(ref.key)",
    "    return kind===4&&!ref.parts[1]?0:kind",
    "  },"
  ].join("\n");
  const count = source.split(needle).length - 1;
  if (count !== 1) {
    throw new Error("Pinned Web Sim property selector changed: expected one select_property host, found " + count);
  }
  const replacement = [
    "  select_property:i=>{",
    "    const ref=context.ref=guest.typeName(context.fields[i].type)",
    "    const kind=ref.fieldKind??=views.field_kind(ref.key)",
    "    if (globalThis.__runEverythingFieldDiagnosticCount < 250) {",
    "      globalThis.__runEverythingFieldDiagnosticCount++",
    "      console.info('RUNEVERYTHING_PROPERTY_FIELD',JSON.stringify({index:i,key:ref.key,kind,parts:ref.parts?.map(p=>p.name??p.key??'')}))",
    "    }",
    "    return kind===4&&!ref.parts[1]?0:kind",
    "  },"
  ].join("\n");
  return "globalThis.__runEverythingFieldDiagnosticCount ??= 0;\n" + source.replace(needle, replacement);
}

export function patchWebSimStateObjectFields(lifecycleSource, propertiesSource) {
  const fieldNeedle = 'if starts(ws, key,"[LazyState]y") || starts(ws, key,"[State]y") { 1u64 }';
  const fieldCount = lifecycleSource.split(fieldNeedle).length - 1;
  if (fieldCount !== 1) {
    throw new Error("Pinned Web Sim field classifier changed: expected one State/ LazyState rule, found " + fieldCount);
  }
  const fieldReplacement = 'if starts(ws, key,"[LazyState]y") || starts(ws, key,"[State]y") || starts(ws, key,"[StateObject]y") { 1u64 }';
  const patchedLifecycle = lifecycleSource.replace(fieldNeedle, fieldReplacement);

  const stateLocationNeedle = 'let offset = if metadata_matches(ws, meta,"LazyState") || metadata_matches(ws, meta,"State") { word32_at(ws, sat_add(meta,20u64)) } else { 24u64 };';
  const stateLocationCount = propertiesSource.split(stateLocationNeedle).length - 1;
  if (stateLocationCount !== 1) {
    throw new Error("Pinned Web Sim LazyState offset resolver changed: expected one State/LazyState metadata test, found " + stateLocationCount);
  }
  const stateLocationReplacement = 'let offset = if metadata_matches(ws, meta,"LazyState") || metadata_matches(ws, meta,"State") || metadata_matches(ws, meta,"StateObject") { word32_at(ws, sat_add(meta,20u64)) } else { 24u64 };';
  const withStateObjectOffset = propertiesSource.replace(stateLocationNeedle, stateLocationReplacement);

  const storedTypeNeedle = [
    'let start = if key != 0u64 && Host.starts_with(key,"[LazyState]y") { len("[LazyState]y") }',
    '            else { if key != 0u64 && Host.starts_with(key,"[State]y") { len("[State]y") } else { 0u64 } };'
  ].join("\n");
  const storedTypeCount = withStateObjectOffset.split(storedTypeNeedle).length - 1;
  if (storedTypeCount !== 1) {
    throw new Error("Pinned Web Sim stored-type parser changed: expected one LazyState/State generic prefix, found " + storedTypeCount);
  }
  const storedTypeReplacement = [
    'let start = if key != 0u64 && Host.starts_with(key,"[LazyState]y") { len("[LazyState]y") }',
    '            else { if key != 0u64 && Host.starts_with(key,"[State]y") { len("[State]y") }',
    '            else { if key != 0u64 && Host.starts_with(key,"[StateObject]y") { len("[StateObject]y") } else { 0u64 } } };'
  ].join("\n");
  let patchedProperties = withStateObjectOffset.replace(storedTypeNeedle, storedTypeReplacement);
  const missingStateNeedle = 'if !has_state(ws, id) { missing_state(ws, id) };';
  const missingStateCount = patchedProperties.split(missingStateNeedle).length - 1;
  if (missingStateCount !== 1) {
    throw new Error("Pinned Web Sim LazyState failure path changed: expected one missing_state guard, found " + missingStateCount);
  }
  const debugFailure = [
    "if !has_state(ws, id) {",
    "    let lazy = if metadata_matches(ws, meta,\"LazyState\") { 1u64 } else { 0u64 };",
    "    let state = if metadata_matches(ws, meta,\"State\") { 1u64 } else { 0u64 };",
    "    let object = if metadata_matches(ws, meta,\"StateObject\") { 1u64 } else { 0u64 };",
    "    let info = Host.concat_text(Host.text(\" id=\"),Host.pointer_text(id));",
    "    let info = Host.concat_text(info,Host.concat_text(Host.text(\" offset=\"),Host.pointer_text(offset)));",
    "    let info = Host.concat_text(info,Host.concat_text(Host.text(\" slot=\"),Host.pointer_text(slot)));",
    "    let info = Host.concat_text(info,Host.concat_text(Host.text(\" address=\"),Host.pointer_text(address)));",
    "    let info = Host.concat_text(info,Host.concat_text(Host.text(\" meta=\"),Host.pointer_text(meta)));",
    "    let info = Host.concat_text(info,Host.concat_text(Host.text(\" matches=\"),Host.concat_text(Host.pointer_text(lazy),Host.concat_text(Host.text(\"/\"),Host.concat_text(Host.pointer_text(state),Host.concat_text(Host.text(\"/\"),Host.pointer_text(object)))))));",
    "    Host.fail_ref(Host.concat_text(Host.text(\"Missing LazyState storage\"),info))",
    "};"
  ].join("\n");
  patchedProperties = patchedProperties.replace(missingStateNeedle, debugFailure);
  return { lifecycle: patchedLifecycle, properties: patchedProperties };
}

export const STATE_OBJECT_GET = "_$s7SwiftUI11StateObjectV12wrappedValuexvg";
export const LAZY_STATE_GET = "_$s7SwiftUI9LazyStateV12wrappedValuexvg";

export function patchWebSimSwiftUISymbol(source) {
  const classMarker = "export class SwiftUI extends ";
  const classCount = source.split(classMarker).length - 1;
  if (classCount !== 1) {
    throw new Error("Pinned Web Sim SwiftUI class boundary changed: expected one class, found " + classCount);
  }
  const symbolMarker = "  symbol(name) {";
  const symbolCount = source.split(symbolMarker).length - 1;
  if (symbolCount !== 1) {
    throw new Error("Pinned Web Sim SwiftUI symbol resolver changed: expected one symbol method, found " + symbolCount);
  }
  const viewNeedle = "if (views.needs_view_trap(name)) {";
  const symbolStart = source.indexOf(symbolMarker);
  const viewIndex = source.indexOf(viewNeedle, symbolStart);
  if (viewIndex < 0) {
    throw new Error("Pinned Web Sim SwiftUI symbol trap condition changed.");
  }
  const constants = [
    'const STATE_OBJECT_GET = "_$s7SwiftUI11StateObjectV12wrappedValuexvg";',
    'const LAZY_STATE_GET = "_$s7SwiftUI9LazyStateV12wrappedValuexvg";',
    "",
  ].join("\n");
  let patched = source.replace(classMarker, constants + classMarker);
  const patchedSymbolStart = patched.indexOf(symbolMarker);
  const patchedViewIndex = patched.indexOf(viewNeedle, patchedSymbolStart);
  const alias = [
    "if (name === STATE_OBJECT_GET) {",
    "  // StateObject uses Web Sim's native LazyState getter and storage slot.",
    "  // It must not enter UI_GET_STATE, which expects a synthetic state ID.",
    "  const p = super.symbol(LAZY_STATE_GET)",
    "  this.symbols.set(name, p)",
    "  return p",
    "}",
    "    ",
  ].join("\n");
  patched = patched.slice(0, patchedViewIndex) + alias + patched.slice(patchedViewIndex);
  return patched;
}

export function patchWebSimCoreDataInitializers(source) {
  const count = source.split(SWIFTDATA_NEEDLE).length - 1;
  if (count !== 1) {
    throw new Error("Pinned Web Sim SwiftData bridge changed: expected one message dispatcher, found " + count);
  }
  const replacement = [
    "export function swiftDataMessage(g, obj, nameOrSelector, maybeSelector) {",
    "  const explicit = typeof maybeSelector === 'string'",
    "  const name = explicit ? nameOrSelector : g.objName(obj)",
    "  const selector = explicit ? maybeSelector : nameOrSelector",
    "  if (name === 'NSPersistentContainer' &&",
    "      (selector === 'initWithName:' || selector === 'initWithName:managedObjectModel:')) {",
    "    // Reuse the existing Core Data container constructor; it creates the",
    "    // app-scoped persistent store, model, coordinator and managed contexts.",
    "    return call(oil.message, g, obj, name, 'persistentContainerWithName:')",
    "  }",
    "  if (name === 'NSManagedObjectContext' &&",
    "      selector === 'setAutomaticallyMergesChangesFromParent:') {",
    "    const record = g.objects.get(obj)",
    "    const context = record?.value",
    "    if (!context || context.kind !== 'managedObjectContext') return false",
    "    // This bridge uses one app-scoped store for its managed contexts, so",
    "    // sibling/parent writes are already visible. Preserve the Cocoa flag",
    "    // for getters and later synchronization decisions.",
    "    context.automaticallyMergesChangesFromParent = !!g.x(2)",
    "    return true",
    "  }",
    "  if (name === 'NSManagedObjectContext' &&",
    "      selector === 'automaticallyMergesChangesFromParent') {",
    "    const context = g.objects.get(obj)?.value",
    "    if (!context || context.kind !== 'managedObjectContext') return false",
    "    g.reg(0, context.automaticallyMergesChangesFromParent ? 1 : 0)",
    "    return true",
    "  }",
    "  return isSwiftDataClass(name) && call(oil.message, g, obj, name, selector)",
    "}",
  ].join("\n");
  return source.replace(SWIFTDATA_NEEDLE, replacement);
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", timeout: 300000 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(command + " " + args.join(" ") + " failed with exit code " + result.status);
  }
}

async function prepareStaticBuild(sourceRoot, outputRoot) {
  const source = path.resolve(sourceRoot);
  const output = path.resolve(outputRoot);
  const required = [
    "studio/index.html",
    "studio/ui/ios-worker.js",
    "studio/ui/ios.wasm",
    "studio/ui/unicorn_aarch64.js",
    "studio/ui/import-worker.js",
    "studio/ui/lzfse.wasm",
    "fonts/inter.woff2",
    "mark.svg",
    "notices.txt",
  ];
  for (const relative of required) await readFile(path.join(source, relative));

  await mkdir(output, { recursive: true });
  await cp(path.join(source, "studio"), path.join(output, "studio"), { recursive: true, force: true });
  await cp(path.join(source, "fonts"), path.join(output, "fonts"), { recursive: true, force: true });
  await cp(path.join(source, "mark.svg"), path.join(output, "mark.svg"), { force: true });
  await cp(path.join(source, "notices.txt"), path.join(output, "notices.txt"), { force: true });

  const worker = await readFile(path.join(output, "studio/ui/ios-worker.js"), "utf8");
  if (!worker.includes("___isPlatformVersionAtLeast")) {
    throw new Error("Built iOS worker does not include the availability shim.");
  }
  const manifest = {
    engine: "Web Sim Studio",
    sourceRepository: "https://github.com/nearbycoder/web-sim",
    sourceRef: WEBSIM_SOURCE_COMMIT,
    sourceBranch: "main",
    build: "node scripts/build-site.mjs --fetch",
    sourceStudioPath: "dist/pages/studio/",
    sourceLicense: "MIT; see notices.txt for bundled third-party licenses",
    compatibility: {
      symbols: ["___isPlatformVersionAtLeast", "NSPersistentContainer.initWithName:", "NSPersistentContainer.initWithName:managedObjectModel:", "NSManagedObjectContext.setAutomaticallyMergesChangesFromParent:", "SwiftUI.StateObject.wrappedValue via native LazyState getter stub", "SwiftUI.StateObject field injection as LazyState", "LazyState failure offset diagnostics"],
      coreData: "NSPersistentContainer initializers use the existing browser-persisted Core Data bridge",
    },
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
    "<title>RunEverything IPA Engine</title>",
    '<a href="studio/">Open RunEverything IPA engine</a></html>',
    "",
  ].join("\n"));
  return { output, workerBytes: Buffer.byteLength(worker), manifest };
}

export async function prepare(sourceProjectRoot, outputRoot) {
  const project = path.resolve(sourceProjectRoot);
  const cpuPath = path.join(project, "runtime/ios/cpu.mjs");
  const swiftDataPath = path.join(project, "runtime/ios/swiftdata.mjs");
  const swiftUIPath = path.join(project, "runtime/ios/swiftui.mjs");
  const viewsWasmPath = path.join(project, "runtime/ios/views-wasm.mjs");
  const lifecyclePath = path.join(project, "blood/views/src/lifecycle.blood");
  const propertiesPath = path.join(project, "blood/views/src/properties.blood");
  const cpu = await readFile(cpuPath, "utf8");
  const swiftData = await readFile(swiftDataPath, "utf8");
  const swiftUI = await readFile(swiftUIPath, "utf8");
  const viewsWasm = await readFile(viewsWasmPath, "utf8");
  const lifecycle = await readFile(lifecyclePath, "utf8");
  const properties = await readFile(propertiesPath, "utf8");
  const patchedCPU = patchWebSimCPU(cpu);
  const patchedSwiftData = patchWebSimCoreDataInitializers(swiftData);
  const patchedSwiftUI = patchWebSimSwiftUISymbol(swiftUI);
  const patchedViewsWasm = patchWebSimFieldDiagnostics(viewsWasm);
  const stateFields = patchWebSimStateObjectFields(lifecycle, properties);
  await writeFile(cpuPath, patchedCPU, "utf8");
  await writeFile(swiftDataPath, patchedSwiftData, "utf8");
  await writeFile(swiftUIPath, patchedSwiftUI, "utf8");
  await writeFile(viewsWasmPath, patchedViewsWasm, "utf8");
  await writeFile(lifecyclePath, stateFields.lifecycle, "utf8");
  await writeFile(propertiesPath, stateFields.properties, "utf8");

  // The modified Blood source must be recompiled into runtime/wasm/views.mjs
  // before the static Studio bundles the runtime.
  run(process.execPath, ["scripts/compile-blood.mjs", "views"], project);
  run(process.execPath, ["scripts/build-site.mjs", "--fetch"], project);
  return prepareStaticBuild(path.join(project, "dist/pages"), outputRoot);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [sourceProjectRoot, outputRoot] = process.argv.slice(2);
  if (!sourceProjectRoot || !outputRoot) {
    throw new Error("Usage: node scripts/prepare-ipa-websim-engine.mjs <web-sim-source-root> <output-directory>");
  }
  const result = await prepare(sourceProjectRoot, outputRoot);
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}
