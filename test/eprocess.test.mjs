import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEProcess, runEProcess, checkAlpha, checkScore, DEFAULT_C } from '../lib/eprocess.mjs';

const close = (a, b, tol = 1e-12) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b}`);

test('fixed fraction: known answers', () => {
  const r = runEProcess([1, 1, 1], { bet: 'fixed', fraction: 0.5, stopAtThreshold: false });
  assert.deepEqual(r.path, [1.5, 2.25, 3.375]);
  assert.deepEqual(r.fractions, [0.5, 0.5, 0.5]);
  assert.equal(runEProcess([-1], { bet: 'fixed', fraction: 0.5 }).eValue, 0.5);
  // 1.5^7 = 17.09 < 20 <= 1.5^8 = 25.63, so at alpha = 0.05 it stops at task 8
  const s = runEProcess(new Array(30).fill(1), { bet: 'fixed', fraction: 0.5, alpha: 0.05 });
  assert.equal(s.stoppedAt, 8);
  assert.equal(s.n, 8);
  assert.equal(s.rejected, true);
  close(s.eValue, 1.5 ** 8);
});

test('stop boundary: a value exactly equal to 1/alpha rejects', () => {
  // alpha = 1/1.5625 inverts exactly; fixed fraction 0.25 gives 1.25, then exactly 1.5625 after two +1 tasks
  const alpha = 1 / 1.5625;
  assert.equal(1 / alpha, 1.5625);
  const r = runEProcess([1, 1, 1, 1], { bet: 'fixed', fraction: 0.25, alpha });
  assert.deepEqual(r.path, [1.25, 1.5625]);
  assert.equal(r.stoppedAt, 2);
  assert.equal(r.rejected, true);
  assert.equal(r.eValue, 1.5625);
  const p = createEProcess({ bet: 'fixed', fraction: 0.25, alpha });
  p.update(1);
  p.update(1);
  assert.equal(p.stoppedAt, 2);
  assert.equal(p.frozenAt, 2);
});

test('aGRAPA: hand-computed three-step path (c = 0.5)', () => {
  // t=1: mu_0 = 1/2 = m, so lambda = 0 and K_1 = 1.
  //      X_1 = 0.75, mu_1 = (0.5 + 0.75)/2 = 0.625, sumSq = (0.75 - 0.625)^2 = 0.015625
  // t=2: s2 = (0.05 + 0.015625)/2 = 0.0328125, lambda = 0.125 / (0.0328125 + 0.015625) = 2.58 -> clipped to c/m = 1
  //      beta = 1/2, factor = 1 + 0.5 * (-0.5) = 0.75. X_2 = 0.25, mu_2 = (0.5 + 1)/3 = 0.5
  // t=3: mu_2 - m = 0, so lambda = 0 and K_3 = K_2 = 0.75
  const r = runEProcess([0.5, -0.5, 1], { c: 0.5, stopAtThreshold: false });
  assert.deepEqual(r.fractions, [0, 0.5, 0]);
  assert.deepEqual(r.path, [1, 0.75, 0.75]);
});

test('aGRAPA: untruncated bet matches the formula (c = 0.99)', () => {
  // t=2: mu_1 = 0.55, s2_1 = (0.05 + 0.0025)/2 = 0.02625, lambda = 0.05 / (0.02625 + 0.0025)
  const lambda = 0.05 / (0.02625 + 0.0025);
  const r = runEProcess([0.2, 0.2], { c: 0.99, stopAtThreshold: false });
  close(r.fractions[1], lambda / 2);
  close(r.path[1], 1 + lambda * 0.1);
  close(r.path[1], 1.1739130434782608, 1e-12);
});

test('aGRAPA: all +1 bets at the cap c/m and stops at 1/alpha', () => {
  const r = runEProcess(new Array(50).fill(1), { c: 0.5, alpha: 0.05 });
  // K_1 = 1, then factor 1.5 each step: 1.5^8 = 25.6 >= 20 at t = 9
  assert.equal(r.stoppedAt, 9);
  close(r.eValue, 1.5 ** 8);
  assert.equal(DEFAULT_C, 0.5);
});

test('bets are predictable: the fraction used at task t does not depend on D_t', () => {
  const a = runEProcess([0.3, -0.2, 0.9, 1], { stopAtThreshold: false });
  const b = runEProcess([0.3, -0.2, 0.9, -1], { stopAtThreshold: false });
  assert.deepEqual(a.fractions, b.fractions);
  const p = createEProcess({});
  const q = createEProcess({});
  for (const d of [0.1, 0.4, -0.3]) {
    p.update(d);
    q.update(d);
  }
  assert.equal(p.nextFraction(), q.nextFraction());
  p.update(1);
  q.update(-1);
  assert.notEqual(p.value, q.value);
});

test('all ties: capital stays exactly 1 and nothing is rejected', () => {
  for (const opts of [{}, { bet: 'fixed', fraction: 0.3 }]) {
    const r = runEProcess(new Array(2000).fill(0), opts);
    assert.equal(r.eValue, 1);
    assert.equal(r.rejected, false);
    assert.equal(r.stoppedAt, null);
    assert.ok(r.path.every((v) => v === 1));
  }
});

test('empty input: no data, no rejection, e-value 1', () => {
  const r = runEProcess([]);
  assert.equal(r.n, 0);
  assert.deepEqual(r.path, []);
  assert.equal(r.eValue, 1);
  assert.equal(r.rejected, false);
  assert.equal(r.stoppedAt, null);
});

test('scores outside [-1, 1] or not finite are refused', () => {
  for (const bad of [1.0001, -1.5, NaN, Infinity, -Infinity, '0.5', null, undefined]) {
    assert.throws(() => runEProcess([0.1, bad]), RangeError);
    assert.throws(() => checkScore(bad), RangeError);
  }
  assert.equal(checkScore(-1), -1);
  assert.equal(checkScore(1), 1);
  const p = createEProcess({});
  assert.throws(() => p.update(2), RangeError);
  assert.equal(p.t, 0);
});

test('alpha, c and fraction bounds', () => {
  for (const a of [0, 1, -0.1, 1.5, NaN, Infinity, '0.05']) assert.throws(() => checkAlpha(a), RangeError);
  assert.equal(checkAlpha(1e-9), 1e-9);
  assert.equal(checkAlpha(0.999), 0.999);
  for (const c of [0, 1, -0.5, 1.5, NaN]) assert.throws(() => createEProcess({ c }), RangeError);
  assert.throws(() => createEProcess({ bet: 'fixed' }), RangeError);
  assert.throws(() => createEProcess({ bet: 'fixed', fraction: 1 }), RangeError);
  assert.throws(() => createEProcess({ bet: 'fixed', fraction: -0.1 }), RangeError);
  assert.throws(() => createEProcess({ bet: 'kelly' }), RangeError);
  assert.throws(() => createEProcess({ direction: 'sideways' }), RangeError);
  assert.throws(() => createEProcess({ alpha: 0.05, freezeAt: 10 }), RangeError);
  assert.throws(() => runEProcess('abc'), TypeError);
});

test('capital stays strictly positive: each factor is at least 1 - c', () => {
  const ds = [];
  for (let i = 0; i < 30; i++) ds.push(1);
  for (let i = 0; i < 200; i++) ds.push(-1);
  const r = runEProcess(ds, { c: 0.75, stopAtThreshold: false });
  for (let t = 1; t < r.path.length; t++) {
    assert.ok(r.path[t] > 0);
    assert.ok(r.path[t] / r.path[t - 1] >= 1 - 0.75 - 1e-12);
  }
  for (const f of r.fractions) assert.ok(f >= 0 && f <= 0.75);
});

test("direction 'harm' is the same test on -D", () => {
  const ds = [0.4, -0.9, -1, 0.2, -0.6, -1, -1, -0.8];
  const h = runEProcess(ds, { direction: 'harm', stopAtThreshold: false });
  const i = runEProcess(ds.map((d) => -d), { stopAtThreshold: false });
  assert.deepEqual(h.path, i.path);
  const strong = runEProcess(new Array(40).fill(-1), { direction: 'harm', bet: 'fixed', fraction: 0.5 });
  assert.equal(strong.stoppedAt, 8);
  const none = runEProcess(new Array(40).fill(-1), { direction: 'improve', bet: 'fixed', fraction: 0.5 });
  assert.equal(none.rejected, false);
});

test('freezing: after reaching freezeAt the value no longer moves', () => {
  const p = createEProcess({ bet: 'fixed', fraction: 0.5, alpha: 0.05 });
  for (let i = 0; i < 8; i++) p.update(1);
  assert.equal(p.stoppedAt, 8);
  assert.equal(p.frozen, true);
  const v = p.value;
  p.update(-1);
  p.update(-1);
  assert.equal(p.value, v);
  assert.equal(p.t, 10);
  assert.equal(p.frozenAt, 8, 'frozenAt records the first freeze and is never moved by later updates');
  assert.equal(p.snapshot().frozenAt, 8);
  // without stopping, the path keeps moving past the threshold
  const r = runEProcess(new Array(12).fill(1), { bet: 'fixed', fraction: 0.5, stopAtThreshold: false });
  assert.equal(r.n, 12);
  assert.equal(r.stoppedAt, 8);
  close(r.eValue, 1.5 ** 12);
});
