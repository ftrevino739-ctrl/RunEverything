#!/usr/bin/env node
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2];
if (!root) throw new Error("Usage: node scripts/test-websim-stateobject-import.mjs <web-sim-source-root>");

const modulePath = path.join(path.resolve(root), "runtime/ios/views-wasm.mjs");
const { views } = await import(pathToFileURL(modulePath).href);
const stateGetter = "_$s7SwiftUI5StateV12wrappedValuexvg";
const stateObjectGetter = "_$s7SwiftUI11StateObjectV12wrappedValuexvg";
const stateOp = views.view_import(stateGetter);
const stateObjectOp = views.view_import(stateObjectGetter);
const stateObjectNeedsTrap = views.needs_view_trap(stateObjectGetter);

const result = {
  stateGetterOperation: stateOp,
  stateObjectGetterOperation: stateObjectOp,
  stateObjectNeedsInterpreterTrap: stateObjectNeedsTrap,
  aliasesStateGetter: stateOp !== 0 && stateObjectOp === stateOp,
};
console.log(JSON.stringify(result, null, 2));

assert.notEqual(stateOp, 0, "The baseline SwiftUI.State getter should be implemented");
assert.equal(stateObjectOp, stateOp, "StateObject.wrappedValue must reuse the exact State getter operation");
assert.equal(stateObjectNeedsTrap, true, "StateObject.wrappedValue must use the interpreter trap path");
