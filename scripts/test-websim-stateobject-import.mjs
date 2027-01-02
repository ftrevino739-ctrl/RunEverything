#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2];
if (!root) throw new Error("Usage: node scripts/test-websim-stateobject-import.mjs <web-sim-source-root>");

const sourceRoot = path.resolve(root);
const modulePath = path.join(sourceRoot, "runtime/ios/views-wasm.mjs");
const swiftuiPath = path.join(sourceRoot, "runtime/ios/swiftui.mjs");
const { views } = await import(pathToFileURL(modulePath).href);
const swiftuiSource = await readFile(swiftuiPath, "utf8");
const stateGetter = "_$s7SwiftUI5StateV12wrappedValuexvg";
const stateObjectGetter = "_$s7SwiftUI11StateObjectV12wrappedValuexvg";
const lazyStateGetter = "_$s7SwiftUI9LazyStateV12wrappedValuexvg";
const stateOp = views.view_import(stateGetter);
const stateObjectViewOp = views.view_import(stateObjectGetter);
const stateObjectNeedsViewTrap = views.needs_view_trap(stateObjectGetter);

const result = {
  stateGetterOperation: stateOp,
  stateObjectViewOperation: stateObjectViewOp,
  stateObjectNeedsViewTrap,
  nativeLazyStateGetter: swiftuiSource.includes("super.symbol(LAZY_STATE_GET)"),
  hasStateObjectToLazyStateAlias: swiftuiSource.includes("name === STATE_OBJECT_GET") &&
    swiftuiSource.includes(lazyStateGetter),
};
console.log(JSON.stringify(result, null, 2));

assert.notEqual(stateOp, 0, "The baseline SwiftUI.State getter should be implemented");
assert.equal(stateObjectViewOp, 0, "StateObject getter must not enter the generic State view trap");
assert.equal(stateObjectNeedsViewTrap, false, "StateObject getter must stay out of the UI_GET_STATE trap path");
assert.equal(result.nativeLazyStateGetter, true, "The StateObject symbol must resolve through the native LazyState getter");
assert.equal(result.hasStateObjectToLazyStateAlias, true, "The exact StateObject symbol must alias the LazyState getter");
