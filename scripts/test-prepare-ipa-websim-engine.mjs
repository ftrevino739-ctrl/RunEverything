import test from "node:test";
import assert from "node:assert/strict";
import {
  IOS_AVAILABILITY_VERSION,
  WEBSIM_SOURCE_COMMIT,
  isIOSPlatformVersionAtLeast,
  patchWebSimCPU,
  patchWebSimCoreDataInitializers,
  patchWebSimStateObjectBridge,
} from "./prepare-ipa-websim-engine.mjs";

test("availability helper follows the pinned iOS 18.0.0 runtime version", () => {
  assert.equal(WEBSIM_SOURCE_COMMIT, "238b71f40ce336911d0213efa69900cc747e2987");
  assert.deepEqual(IOS_AVAILABILITY_VERSION, [18, 0, 0]);
  assert.equal(isIOSPlatformVersionAtLeast(2, 16, 0, 0), 1);
  assert.equal(isIOSPlatformVersionAtLeast(2, 18, 0, 0), 1);
  assert.equal(isIOSPlatformVersionAtLeast(2, 18, 0, 1), 0);
  assert.equal(isIOSPlatformVersionAtLeast(2, 18, 1, 0), 0);
  assert.equal(isIOSPlatformVersionAtLeast(2, 19, 0, 0), 0);
  assert.equal(isIOSPlatformVersionAtLeast(1, 16, 0, 0), 0);
});

test("ARM64 CPU patch implements only the iOS availability helper", () => {
  const original = [
    "before",
    "  dispatch(name) {throw new Error('Unimplemented iOS import '+name)}",
    "after",
  ].join("\n");
  const patched = patchWebSimCPU(original);
  assert.notEqual(patched, original);
  assert.match(patched, /name === '___isPlatformVersionAtLeast'/);
  assert.match(patched, /const current = \[18, 0, 0\]/);
  assert.match(patched, /this\.reg\(0, available\)/);
  assert.match(patched, /throw new Error\('Unimplemented iOS import ' \+ name\)/);
  assert.equal(patched.includes("if (name === 'some-other-import')"), false);
});

test("ARM64 CPU patch refuses unexpected or already-patched dispatchers", () => {
  assert.throws(() => patchWebSimCPU("no dispatcher"), /expected one base dispatcher, found 0/);
  const twice = [
    "  dispatch(name) {throw new Error('Unimplemented iOS import '+name)}",
    "  dispatch(name) {throw new Error('Unimplemented iOS import '+name)}",
  ].join("\n");
  assert.throws(() => patchWebSimCPU(twice), /found 2/);
});

test("Core Data initializer aliases use the existing persistent-container implementation", () => {
  const original = [
    "export function swiftDataMessage(g, obj, nameOrSelector, maybeSelector) {",
    "  const explicit = typeof maybeSelector === 'string'",
    "  const name = explicit ? nameOrSelector : g.objName(obj)",
    "  return isSwiftDataClass(name) && call(oil.message, g, obj, name, explicit ? maybeSelector : nameOrSelector)",
    "}",
  ].join("\n");
  const patched = patchWebSimCoreDataInitializers(original);
  assert.notEqual(patched, original);
  assert.match(patched, /name === 'NSPersistentContainer'/);
  assert.match(patched, /selector === 'initWithName:'/);
  assert.match(patched, /selector === 'initWithName:managedObjectModel:'/);
  assert.match(patched, /'persistentContainerWithName:'/);
  assert.match(patched, /selector === 'setAutomaticallyMergesChangesFromParent:'/);
  assert.match(patched, /selector === 'automaticallyMergesChangesFromParent'/);
  assert.match(patched, /context\.automaticallyMergesChangesFromParent = !!g\.x\(2\)/);
  assert.match(patched, /g\.reg\(0, context\.automaticallyMergesChangesFromParent \? 1 : 0\)/);
  assert.match(patched, /return isSwiftDataClass\(name\) && call\(oil\.message, g, obj, name, selector\)/);
});

test("Core Data bridge patch refuses unknown or ambiguous source layouts", () => {
  assert.throws(() => patchWebSimCoreDataInitializers("no bridge"), /expected one message dispatcher, found 0/);
  const duplicate = [
    "export function swiftDataMessage(g, obj, nameOrSelector, maybeSelector) {",
    "  const explicit = typeof maybeSelector === 'string'",
    "  const name = explicit ? nameOrSelector : g.objName(obj)",
    "  return isSwiftDataClass(name) && call(oil.message, g, obj, name, explicit ? maybeSelector : nameOrSelector)",
    "}",
    "",
    "export function swiftDataMessage(g, obj, nameOrSelector, maybeSelector) {",
    "  const explicit = typeof maybeSelector === 'string'",
    "  const name = explicit ? nameOrSelector : g.objName(obj)",
    "  return isSwiftDataClass(name) && call(oil.message, g, obj, name, explicit ? maybeSelector : nameOrSelector)",
    "}",
  ].join("\n");
  assert.throws(() => patchWebSimCoreDataInitializers(duplicate), /found 2/);
});

test("StateObject.wrappedValue maps to the existing State getter trap only", () => {
  const original = [
    "const refs=new Map()",
    "export const views=makeViews({",
    "  host",
    "},{reentrantWsBytes:32768,reentrantExtra:()=>markdownSpan})",
    "export function equalBytes(left,right) {",
  ].join("\n");
  const patched = patchWebSimStateObjectBridge(original);
  assert.notEqual(patched, original);
  assert.ok(patched.includes("views.view_import = name => nativeViewImport(name === STATE_OBJECT_GET ? STATE_GET : name);"));
  assert.ok(patched.includes("views.needs_view_trap = name => name === STATE_OBJECT_GET || nativeNeedsViewTrap(name);"));
  assert.ok(patched.includes("const STATE_OBJECT_GET = \"_$s7SwiftUI11StateObjectV12wrappedValuexvg\";"));
});

test("StateObject bridge patch refuses changed or ambiguous view bundles", () => {
  assert.throws(() => patchWebSimStateObjectBridge("no views export"), /expected one views export boundary, found 0/);
  const duplicate = [
    "},{reentrantWsBytes:32768,reentrantExtra:()=>markdownSpan})",
    "},{reentrantWsBytes:32768,reentrantExtra:()=>markdownSpan})",
  ].join("\n");
  assert.throws(() => patchWebSimStateObjectBridge(duplicate), /found 2/);
});
