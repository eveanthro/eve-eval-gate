import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRng, rngFromState, deriveSeed, hashString } from '../lib/rng.mjs';

test('xoshiro128** known answer from state (1,2,3,4), worked by hand from the algorithm', () => {
  // out1 = rotl(2*5, 7) * 9 = 1280 * 9 = 11520
  // state -> (7, 0, 1026, 12288); out2 = rotl(0*5, 7) * 9 = 0
  // state -> (12295, 1029, 1029, 25165824); out3 = rotl(1029*5, 7) * 9 = 658560 * 9 = 5927040
  const r = rngFromState([1, 2, 3, 4]);
  assert.equal(r.nextUint32(), 11520);
  assert.deepEqual(r.state(), [7, 0, 1026, 12288]);
  assert.equal(r.nextUint32(), 0);
  assert.equal(r.nextUint32(), 5927040);
});

test('FNV-1a 32-bit known answers', () => {
  assert.equal(hashString(''), 0x811c9dc5);
  assert.equal(hashString('a'), 0xe40c292c);
  assert.equal(hashString('foobar'), 0xbf9cf968);
});

test('same seed gives the same stream; different seeds differ', () => {
  const a = createRng(42);
  const b = createRng(42);
  const c = createRng(43);
  const xa = Array.from({ length: 20 }, () => a.nextUint32());
  const xb = Array.from({ length: 20 }, () => b.nextUint32());
  const xc = Array.from({ length: 20 }, () => c.nextUint32());
  assert.deepEqual(xa, xb);
  assert.notDeepEqual(xa, xc);
  assert.deepEqual(createRng('abc').state(), createRng('abc').state());
});

test('next() is in [0,1) with a sensible mean; int(n) stays in range', () => {
  const r = createRng(7);
  let s = 0;
  const n = 20000;
  for (let i = 0; i < n; i++) {
    const u = r.next();
    assert.ok(u >= 0 && u < 1);
    s += u;
  }
  assert.ok(Math.abs(s / n - 0.5) < 0.01);
  for (let i = 0; i < 1000; i++) {
    const k = r.int(6);
    assert.ok(Number.isInteger(k) && k >= 0 && k < 6);
  }
});

test('deriveSeed is deterministic and order-sensitive; bad inputs are refused', () => {
  assert.equal(deriveSeed('x', 1, 2), deriveSeed('x', 1, 2));
  assert.notEqual(deriveSeed('x', 1, 2), deriveSeed('x', 2, 1));
  assert.ok(Number.isInteger(deriveSeed('x')) && deriveSeed('x') >= 0 && deriveSeed('x') <= 0xffffffff);
  assert.throws(() => deriveSeed(), TypeError);
  assert.throws(() => deriveSeed(-1), TypeError);
  assert.throws(() => deriveSeed(1.5), TypeError);
  assert.throws(() => createRng(-3), TypeError);
  assert.throws(() => createRng(2 ** 32), TypeError);
  assert.throws(() => rngFromState([0, 0, 0, 0]), RangeError);
  assert.throws(() => rngFromState([1, 2, 3]), TypeError);
  assert.throws(() => createRng(1).int(0), RangeError);
});
