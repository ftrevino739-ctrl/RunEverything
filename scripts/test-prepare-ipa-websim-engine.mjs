import test from "node:test";
import assert from "node:assert/strict";
import {
  IOS_AVAILABILITY_VERSION,
  isIOSPlatformVersionAtLeast,
  patchWebSimIOSWorker,
} from "./prepare-ipa-websim-engine.mjs";

test("availability helper follows the pinned iOS 18.0.0 runtime version", () => {
  assert.deepEqual(IOS_AVAILABILITY_VERSION, [18, 0, 0]);
  assert.equal(isIOSPlatformVersionAtLeast(2, 16, 0, 0), 1);
  assert.equal(isIOSPlatformVersionAtLeast(2, 18, 0, 0), 1);
  assert.equal(isIOSPlatformVersionAtLeast(2, 18, 0, 1), 0);
  assert.equal(isIOSPlatformVersionAtLeast(2, 18, 1, 0), 0);
  assert.equal(isIOSPlatformVersionAtLeast(2, 19, 0, 0), 0);
  assert.equal(isIOSPlatformVersionAtLeast(1, 16, 0, 0), 0);
});

test("worker patch handles only the exact iOS availability import", () => {
  const original = 'before;dispatch(Q){throw new Error("Unimplemented iOS import "+Q)};after';
  const patched = patchWebSimIOSWorker(original);
  assert.notEqual(patched, original);
  assert.match(patched, /Q==="___isPlatformVersionAtLeast"/);
  assert.match(patched, /this\.reg\(0,available\)/);
  assert.match(patched, /throw new Error\("Unimplemented iOS import "\+Q\)/);
  assert.equal(patched.includes('dispatch(Q){throw new Error("Unimplemented iOS import "+Q)}'), false);
});

test("worker patch refuses an unknown or already patched bundle", () => {
  assert.throws(() => patchWebSimIOSWorker("no dispatcher here"), /expected one base import dispatcher, found 0/);
  const twice = [
    'dispatch(Q){throw new Error("Unimplemented iOS import "+Q)}',
    'dispatch(Q){throw new Error("Unimplemented iOS import "+Q)}',
  ].join(";");
  assert.throws(() => patchWebSimIOSWorker(twice), /found 2/);
});
