import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalQuantile, classicalMean, ppiMean, ppiTunedLambda } from '../lib/ppi.mjs';
import { createRng } from '../lib/rng.mjs';

const close = (a, b, tol = 1e-12) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b} (tol ${tol})`);

// small synthetic data set used by several known-answer tests
const Y = [1, 0, 1, 1, 0, 1];
const F = [0.9, 0.2, 0.7, 0.8, 0.4, 0.6];
const FU = [0.6, 0.4, 0.9, 0.1, 0.5, 0.7, 0.8, 0.3, 0.2, 0.95];

const avg = (v) => v.reduce((a, b) => a + b, 0) / v.length;
const varB = (v) => {
  const m = avg(v);
  return v.reduce((a, x) => a + (x - m) * (x - m), 0) / v.length;
};
const covB = (a, b) => {
  const ma = avg(a);
  const mb = avg(b);
  return a.reduce((s, x, i) => s + (x - ma) * (b[i] - mb), 0) / a.length;
};

test('normal quantile known answers', () => {
  close(normalQuantile(0.975), 1.959963984540054, 1e-8);
  close(normalQuantile(0.95), 1.6448536269514722, 1e-8);
  close(normalQuantile(0.995), 2.5758293035489004, 1e-8);
  close(normalQuantile(0.001), -3.090232306167813, 1e-7);
  close(normalQuantile(0.5), 0, 1e-15);
  close(normalQuantile(0.2), -normalQuantile(0.8), 1e-12);
  for (const p of [0, 1, -0.1, 1.1, NaN, '0.5']) assert.throws(() => normalQuantile(p), RangeError);
});

test('classical mean: known answer', () => {
  const r = classicalMean([1, 2, 3, 4], { alpha: 0.05 });
  assert.equal(r.estimate, 2.5);
  close(r.se, Math.sqrt(1.25 / 4));
  close(r.upper - r.estimate, normalQuantile(0.975) * Math.sqrt(1.25 / 4));
  assert.equal(r.method, 'classical');
});

test('PPI (lambda = 1) matches Algorithm 1 of the PPI paper', () => {
  const n = Y.length;
  const N = FU.length;
  const rect = avg(F.map((f, i) => f - Y[i]));
  const theta = avg(FU) - rect;
  const s2fy = avg(F.map((f, i) => (f - Y[i] - rect) ** 2));
  const s2f = varB(FU);
  const se = Math.sqrt(s2fy / n + s2f / N);
  const r = ppiMean({ y: Y, fLabeled: F, fUnlabeled: FU, lambda: 1, alpha: 0.1 });
  assert.equal(r.method, 'ppi');
  close(r.estimate, theta);
  close(r.se, se);
  close(r.lower, theta - normalQuantile(0.95) * se);
});

test('lambda = 0 is the classical mean of the gold labels', () => {
  const r = ppiMean({ y: Y, fLabeled: F, fUnlabeled: FU, lambda: 0 });
  const c = classicalMean(Y);
  close(r.estimate, c.estimate);
  close(r.se, c.se);
});

test('PPI++ tuned lambda matches Cov_n(y,f) / ((1 + n/N) Var_{N+n}(f))', () => {
  const n = Y.length;
  const N = FU.length;
  const lam = covB(Y, F) / ((1 + n / N) * varB(F.concat(FU)));
  close(ppiTunedLambda({ y: Y, fLabeled: F, fUnlabeled: FU }), lam, 1e-9);
  const r = ppiMean({ y: Y, fLabeled: F, fUnlabeled: FU });
  assert.equal(r.method, 'ppi++');
  close(r.lambda, lam, 1e-9);
  close(r.estimate, avg(Y) + lam * (avg(FU) - avg(F)), 1e-9);
});

test('multi-predictor PPI++ with one column equals scalar PPI++', () => {
  const a = ppiMean({ y: Y, fLabeled: F, fUnlabeled: FU });
  const b = ppiMean({ y: Y, fLabeled: F.map((x) => [x]), fUnlabeled: FU.map((x) => [x]) });
  close(a.estimate, b.estimate);
  close(a.se, b.se);
  close(a.lambda, b.lambda);
  assert.equal(b.p, 1);
});

test('edge cases: constant predictor gives lambda 0; duplicated predictors stay finite', () => {
  const c = ppiMean({ y: Y, fLabeled: F.map(() => 0.5), fUnlabeled: FU.map(() => 0.5) });
  assert.equal(c.lambda, 0);
  close(c.estimate, avg(Y));
  const single = ppiMean({ y: Y, fLabeled: F, fUnlabeled: FU });
  const dup = ppiMean({ y: Y, fLabeled: F.map((x) => [x, x]), fUnlabeled: FU.map((x) => [x, x]) });
  assert.equal(dup.method, 'multi-predictor ppi++');
  assert.ok(dup.lambda.every(Number.isFinite));
  close(dup.lambda[0] + dup.lambda[1], single.lambda, 1e-6);
  close(dup.estimate, single.estimate, 1e-6);
});

test('multiplying the predictors by a constant leaves the estimate and interval unchanged (the ridge is relative)', () => {
  const rows = (v, k) => v.map((x, i) => [x * k, (1 - x) * (i % 3) * k]);
  const ref = ppiMean({ y: Y, fLabeled: rows(F, 1), fUnlabeled: rows(FU, 1) });
  for (const k of [1e-6, 1e-3, 1e3, 1e6]) {
    const r = ppiMean({ y: Y, fLabeled: rows(F, k), fUnlabeled: rows(FU, k) });
    close(r.estimate, ref.estimate, 1e-9);
    close(r.se, ref.se, 1e-9);
    for (let j = 0; j < 2; j++) close(r.lambda[j] * k, ref.lambda[j], 1e-6 * Math.max(1, Math.abs(ref.lambda[j])));
  }
  const one = ppiMean({ y: Y, fLabeled: F, fUnlabeled: FU });
  const tiny = ppiMean({ y: Y, fLabeled: F.map((x) => x * 1e-6), fUnlabeled: FU.map((x) => x * 1e-6) });
  close(tiny.estimate, one.estimate, 1e-9);
  close(tiny.se, one.se, 1e-9);
});

test('input checks', () => {
  assert.throws(() => ppiMean({ y: [1], fLabeled: [1], fUnlabeled: [1, 2] }), RangeError);
  assert.throws(() => ppiMean({ y: Y, fLabeled: F.slice(1), fUnlabeled: FU }), RangeError);
  assert.throws(() => ppiMean({ y: Y, fLabeled: F, fUnlabeled: [0.5] }), RangeError);
  assert.throws(() => ppiMean({ y: [1, NaN, 0], fLabeled: [1, 0, 0], fUnlabeled: FU }), TypeError);
  assert.throws(() => ppiMean({ y: Y, fLabeled: F.map((x) => [x, x]), fUnlabeled: FU }), RangeError);
  assert.throws(() => ppiMean({ y: Y, fLabeled: F, fUnlabeled: FU, lambda: 'best' }), TypeError);
  assert.throws(() => ppiMean({ y: Y, fLabeled: F.map((x) => [x, x]), fUnlabeled: FU.map((x) => [x, x]), lambda: 1 }), TypeError);
  assert.throws(() => ppiMean({ y: Y, fLabeled: F, fUnlabeled: FU, alpha: 0 }), RangeError);
  assert.throws(() => ppiMean({ y: Y, fLabeled: F, fUnlabeled: FU, ridge: 0 }), RangeError);
  assert.throws(() => classicalMean([1]), RangeError);
});

// Synthetic world: gold score y in {0,1} with mean 0.3; a good cheap predictor (noisy copy of y),
// and a useless one (pure noise). Only uniforms are drawn.
function world(rng, n, N) {
  const draw = () => {
    const y = rng.next() < 0.3 ? 1 : 0;
    const good = 0.7 * y + 0.3 * rng.next();
    const noise = rng.next();
    return { y, good, noise };
  };
  const lab = Array.from({ length: n }, draw);
  const unl = Array.from({ length: N }, draw);
  return { lab, unl };
}

test('seeded coverage and width: intervals cover near the nominal rate; tuning never pays much for a bad predictor', () => {
  const rng = createRng('ppi-coverage');
  const reps = 300;
  const truth = 0.3;
  const cover = { cls: 0, pp: 0, multi: 0 };
  const width = { cls: 0, pp: 0, ppNoise: 0, plainNoise: 0, multi: 0 };
  for (let r = 0; r < reps; r++) {
    const { lab, unl } = world(rng, 120, 1200);
    const y = lab.map((o) => o.y);
    const cls = classicalMean(y, { alpha: 0.1 });
    const pp = ppiMean({ y, fLabeled: lab.map((o) => o.good), fUnlabeled: unl.map((o) => o.good), alpha: 0.1 });
    const ppNoise = ppiMean({ y, fLabeled: lab.map((o) => o.noise), fUnlabeled: unl.map((o) => o.noise), alpha: 0.1 });
    const plainNoise = ppiMean({ y, fLabeled: lab.map((o) => o.noise), fUnlabeled: unl.map((o) => o.noise), alpha: 0.1, lambda: 1 });
    const multi = ppiMean({ y, fLabeled: lab.map((o) => [o.good, o.noise]), fUnlabeled: unl.map((o) => [o.good, o.noise]), alpha: 0.1 });
    for (const [k, v] of [['cls', cls], ['pp', pp], ['multi', multi]]) if (v.lower <= truth && truth <= v.upper) cover[k] += 1;
    width.cls += cls.upper - cls.lower;
    width.pp += pp.upper - pp.lower;
    width.ppNoise += ppNoise.upper - ppNoise.lower;
    width.plainNoise += plainNoise.upper - plainNoise.lower;
    width.multi += multi.upper - multi.lower;
  }
  // nominal 90%; one binomial SE at 300 reps is about 1.7 points, and the CLT interval is only asymptotic
  for (const k of Object.keys(cover)) assert.ok(cover[k] / reps >= 0.84, `${k} coverage ${cover[k] / reps}`);
  assert.ok(width.pp < 0.6 * width.cls, 'a good predictor should shrink the interval');
  assert.ok(width.multi < 0.6 * width.cls);
  assert.ok(width.ppNoise < 1.05 * width.cls, 'power tuning keeps a useless predictor close to classical');
  assert.ok(width.plainNoise > 1.05 * width.cls, 'plain PPI with a useless predictor is wider than classical');
});
