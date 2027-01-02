import test from "node:test";
import assert from "node:assert/strict";
import {
  IOS_AVAILABILITY_VERSION,
  WEBSIM_SOURCE_COMMIT,
  isIOSPlatformVersionAtLeast,
  patchWebSimCPU,
  patchWebSimCoreDataInitializers,
  patchWebSimStateObjectFields,
  patchWebSimSwiftUISymbol,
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

test("StateObject.wrappedValue routes to the native LazyState getter", () => {
  const original = [
    "import { views } from './views-wasm.mjs'",
    "export class SwiftUI extends Sheets {",
    "  symbol(name) {",
    "    if (views.needs_view_trap(name)) {",
    "      return super.symbol('__view_trap:' + name)",
    "    }",
    "    return super.symbol(name)",
    "  }",
    "}",
  ].join("\n");
  const patched = patchWebSimSwiftUISymbol(original);
  assert.notEqual(patched, original);
  assert.ok(patched.includes('const STATE_OBJECT_GET = "_$s7SwiftUI11StateObjectV12wrappedValuexvg";'));
  assert.ok(patched.includes('const LAZY_STATE_GET = "_$s7SwiftUI9LazyStateV12wrappedValuexvg";'));
  assert.ok(patched.includes("if (name === STATE_OBJECT_GET) {"));
  assert.ok(patched.includes("const p = super.symbol(LAZY_STATE_GET)"));
  assert.ok(patched.includes("if (views.needs_view_trap(name)) {"));
});

test("StateObject native getter patch refuses changed or ambiguous SwiftUI classes", () => {
  assert.throws(() => patchWebSimSwiftUISymbol("no SwiftUI class"), /expected one class, found 0/);
  assert.throws(() => patchWebSimSwiftUISymbol("export class SwiftUI extends A {\n  symbol(name) { return name }\n}"), /symbol trap condition changed/);
  const duplicate = [
    "export class SwiftUI extends Sheets {",
    "  symbol(name) { if (views.needs_view_trap(name)) {",
    "  symbol(name) { if (views.needs_view_trap(name)) {",
    "}",
  ].join("\n");
  assert.throws(() => patchWebSimSwiftUISymbol(duplicate), /expected one symbol method, found 2/);
});

test("StateObject reflected fields are injected as lazy state with their generic model type", () => {
  const lifecycle = 'if starts(ws, key,"[LazyState]y") || starts(ws, key,"[State]y") { 1u64 }';
  const properties = [
    'let offset = if metadata_matches(ws, meta,"LazyState") || metadata_matches(ws, meta,"State") { word32_at(ws, sat_add(meta,20u64)) } else { 24u64 };',
    'let start = if key != 0u64 && Host.starts_with(key,"[LazyState]y") { len("[LazyState]y") }',
    '            else { if key != 0u64 && Host.starts_with(key,"[State]y") { len("[State]y") } else { 0u64 } };',
    'if !has_state(ws, id) { missing_state(ws, id) };'
  ].join("\n");
  const patched = patchWebSimStateObjectFields(lifecycle, properties);
  assert.ok(patched.lifecycle.includes('starts(ws, key,"[StateObject]y") { 1u64 }'));
  assert.ok(patched.properties.includes('Host.starts_with(key,"[StateObject]y")'));
  assert.ok(patched.properties.includes('len("[StateObject]y")'));
});

test("StateObject field adapter also uses the generic metadata offset", () => {
  const lifecycle = 'if starts(ws, key,"[LazyState]y") || starts(ws, key,"[State]y") { 1u64 }';
  const properties = [
    'let offset = if metadata_matches(ws, meta,"LazyState") || metadata_matches(ws, meta,"State") { word32_at(ws, sat_add(meta,20u64)) } else { 24u64 };',
    'let start = if key != 0u64 && Host.starts_with(key,"[LazyState]y") { len("[LazyState]y") }',
    '            else { if key != 0u64 && Host.starts_with(key,"[State]y") { len("[State]y") } else { 0u64 } };',
    'if !has_state(ws, id) { missing_state(ws, id) };'
  ].join("\n");
  const patched = patchWebSimStateObjectFields(lifecycle, properties);
  assert.ok(patched.properties.includes('metadata_matches(ws, meta,"StateObject")'));
  assert.ok(patched.properties.includes('Host.starts_with(key,"[StateObject]y")'));
});

test("StateObject field adapter refuses changed source layouts", () => {
  assert.throws(() => patchWebSimStateObjectFields("no state classifier", "valid"), /expected one State\/ LazyState rule, found 0/);
  assert.throws(() => patchWebSimStateObjectFields(
    'if starts(ws, key,"[LazyState]y") || starts(ws, key,"[State]y") { 1u64 }',
    [
      'let offset = if metadata_matches(ws, meta,"LazyState") || metadata_matches(ws, meta,"State") { word32_at(ws, sat_add(meta,20u64)) } else { 24u64 };',
      'let start = if key != 0u64 && Host.starts_with(key,"[LazyState]y") { len("[LazyState]y") }',
      '            else { if key != 0u64 && Host.starts_with(key,"[State]y") { len("[State]y") } else { 0u64 } };'
    ].join("\n")
  ), /failure path changed/);
});
