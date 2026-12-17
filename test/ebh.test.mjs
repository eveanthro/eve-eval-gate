import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eBH, runSequentialEBH, SEQUENTIAL_GUARANTEE } from '../lib/ebh.mjs';
import { createRng } from '../lib/rng.mjs';

test('known answer: K = 5, alpha = 0.1', () => {
  // K/alpha = 50; k * e_[k]: 40, 50, 30, 8, 5 -> k* = 2 (equality counts)
  const r = eBH([40, 25, 10, 2, 1], 0.1);
  assert.equal(r.kStar, 2);
  assert.deepEqual(r.rejected, [0, 1]);
  assert.equal(r.threshold, 25);
  assert.equal(r.K, 5);
});

test('k* is the largest qualifying k, not the first failure; ties at the cut are kept together', () => {
  // K/alpha = 80; k * e_[k]: 100, 60, 90, 4 -> k* = 3
  const r = eBH([100, 30, 30, 1], 0.05);
  assert.equal(r.kStar, 3);
  assert.deepEqual(r.rejected, [0, 1, 2]);
});

test('K = 1 reduces to e >= 1/alpha', () => {
  assert.deepEqual(eBH([20], 0.05).rejected, [0]);
  assert.deepEqual(eBH([19.99], 0.05).rejected, []);
  assert.deepEqual(eBH([Infinity], 0.05).rejected, [0]);
});

test('empty input and all ties', () => {
  assert.deepEqual(eBH([], 0.05), { K: 0, alpha: 0.05, kStar: 0, threshold: null, rejected: [] });
  assert.equal(eBH([5, 5, 5, 5], 0.05).kStar, 0);
  const all = eBH([25, 25, 25, 25], 0.05); // 4 * 25 = 100 >= 80
  assert.equal(all.kStar, 4);
  assert.deepEqual(all.rejected, [0, 1, 2, 3]);
  assert.equal(all.threshold, 20);
  assert.equal(eBH([1, 1, 1], 0.05).kStar, 0);
  assert.equal(eBH([0, 0], 0.5).kStar, 0);
});

test('input checks', () => {
  assert.throws(() => eBH([1, -0.1], 0.05), RangeError);
  assert.throws(() => eBH([1, NaN], 0.05), RangeError);
  assert.throws(() => eBH([1, '3'], 0.05), RangeError);
  assert.throws(() => eBH('1,2', 0.05), TypeError);
  for (const a of [0, 1, -1, 2, NaN]) assert.throws(() => eBH([1, 2], a), RangeError);
});

function bhOnP(p, alpha) {
  const K = p.length;
  const order = p.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  let kStar = 0;
  for (let k = 1; k <= K; k++) if (order[k - 1][0] <= (alpha * k) / K) kStar = k;
  const cut = kStar === 0 ? -Infinity : order[kStar - 1][0];
  return p.map((v, i) => [v, i]).filter(([v]) => kStar > 0 && v <= cut).map(([, i]) => i);
}

test('e-BH equals BH applied to p = 1/e (seeded random cases), and is order-invariant', () => {
  const rng = createRng('ebh-vs-bh');
  for (let rep = 0; rep < 300; rep++) {
    const K = 1 + rng.int(12);
    // e-values spread over [0.2, 2000] on a rough log grid, so some cross and some do not
    const e = Array.from({ length: K }, () => [0.2, 1, 3, 10, 20, 40, 80, 150, 400, 2000][rng.int(10)] * (0.5 + rng.next()));
    const alpha = [0.01, 0.05, 0.1, 0.2][rng.int(4)];
    const r = eBH(e, alpha);
    // compare with BH on 1/e, staying clear of exact float boundaries
    const p = e.map((v) => 1 / v);
    assert.deepEqual(r.rejected, bhOnP(p, alpha), `K=${K} alpha=${alpha} e=${e}`);
    const perm = e.map((v, i) => [v, i]).reverse();
    const rp = eBH(perm.map(([v]) => v), alpha);
    assert.deepEqual(rp.rejected.map((j) => perm[j][1]).sort((a, b) => a - b), r.rejected);
  }
});

test('sequential: strong claims are rejected, null claims are not; the set is e-BH at the stop', () => {
  const strong = new Array(60).fill(1);
  const nul = new Array(60).fill(0);
  const r = runSequentialEBH([strong, nul, strong, nul, strong], { alpha: 0.05, stop: 'end' });
  assert.deepEqual(r.rejected, [0, 2, 4]);
  assert.equal(r.stoppedAt, 60);
  assert.deepEqual(r.rejected, eBH(r.eValues, 0.05).rejected);
  // frozen at K/alpha = 100 once reached (the factor per step is at most 1 + c)
  for (const k of [0, 2, 4]) assert.ok(r.eValues[k] >= 100 && r.eValues[k] <= 150);
  for (const k of [1, 3]) assert.equal(r.eValues[k], 1);
  assert.equal(r.rejectedCountByStep.length, 60);
  assert.match(SEQUENTIAL_GUARANTEE, /at the stopping time/);
});

test("sequential stop rules: 'first' stops no later than 'all', which stops no later than 'end'", () => {
  const rng = createRng('seq-stop');
  const mk = (pPlus, pMinus) => Array.from({ length: 300 }, () => {
    const u = rng.next();
    return u < pMinus ? -1 : u < 1 - pPlus ? 0 : 1;
  });
  const streams = [mk(0.6, 0.1), mk(0.5, 0.1), mk(0.45, 0.1)];
  const first = runSequentialEBH(streams, { stop: 'first' });
  const all = runSequentialEBH(streams, { stop: 'all' });
  const end = runSequentialEBH(streams, { stop: 'end' });
  assert.ok(first.kStar >= 1);
  assert.ok(first.stoppedAt <= all.stoppedAt && all.stoppedAt <= end.stoppedAt);
  assert.equal(all.kStar, 3);
  assert.equal(end.stoppedAt, 300);
  assert.throws(() => runSequentialEBH(streams, { stop: 'whenever' }), RangeError);
  assert.throws(() => runSequentialEBH([], {}), TypeError);
  assert.throws(() => runSequentialEBH([[0.1, 1.2]], {}), RangeError);
});

test('sequential: unequal lengths and empty streams', () => {
  const r = runSequentialEBH([[], new Array(30).fill(1)], { alpha: 0.1 });
  assert.equal(r.eValues[0], 1);
  assert.deepEqual(r.rejected, [1]);
  const e = runSequentialEBH([[], []], {});
  assert.equal(e.stoppedAt, 0);
  assert.deepEqual(e.rejected, []);
});
