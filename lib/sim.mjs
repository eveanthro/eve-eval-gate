// sim.mjs: seeded Monte Carlo used by scripts/null-run.mjs and by the tests. Synthetic data only.
// Not part of the stable API (names here may change); the stable modules are eprocess, ebh, ppi, gate, rng.
//
// Score distributions (all bounded in [-1, 1], drawn from one uniform per score so runs are reproducible):
//   { type: 'tri', pPlus, pMinus }   D = +1 with prob pPlus, -1 with prob pMinus, 0 otherwise (paired pass/fail)
//   { type: 'uniform', a, b }        D uniform on [a, b], -1 <= a < b <= 1
// Every per-run seed is deriveSeed(SEED_BASE, scenario name, bet label, run index).

import { createHash } from 'node:crypto';
import { createRng, deriveSeed } from './rng.mjs';
import { createEProcess } from './eprocess.mjs';
import { certifyClaims, verdictFrom, VERDICTS } from './gate.mjs';

export const SEED_BASE = 'eve-eval-gate/null-run/v1';

export function distMean(dist) {
  if (dist.type === 'tri') return dist.pPlus - dist.pMinus;
  if (dist.type === 'uniform') return (dist.a + dist.b) / 2;
  throw new TypeError('unknown distribution type');
}

export function scoreFromUniform(u, dist) {
  if (dist.type === 'tri') {
    if (u < dist.pMinus) return -1;
    if (u < 1 - dist.pPlus) return 0;
    return 1;
  }
  if (dist.type === 'uniform') return dist.a + u * (dist.b - dist.a);
  throw new TypeError('unknown distribution type');
}

export const DISTS = Object.freeze({
  'null-coin': { type: 'tri', pPlus: 0.5, pMinus: 0.5 },
  'null-ties': { type: 'tri', pPlus: 0.15, pMinus: 0.15 },
  'null-uniform': { type: 'uniform', a: -1, b: 1 },
  'null-negative': { type: 'tri', pPlus: 0.1, pMinus: 0.2 },
  'effect-0.05': { type: 'tri', pPlus: 0.25, pMinus: 0.2 },
  'effect-0.10': { type: 'tri', pPlus: 0.25, pMinus: 0.15 },
  'effect-0.20': { type: 'tri', pPlus: 0.3, pMinus: 0.1 },
  'harm-0.20': { type: 'tri', pPlus: 0.1, pMinus: 0.3 },
});

export const BET_CONFIGS = Object.freeze({
  'agrapa-c0.5': { bet: 'agrapa', c: 0.5 },
  'fixed-0.2': { bet: 'fixed', fraction: 0.2 },
});

function round12(x) {
  return Number.isInteger(x) ? x : Number(x.toPrecision(12));
}

function digestLines(lines) {
  return createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex');
}

// One run of a single e-process (direction 'improve'), stopped at 1/alpha or at maxT.
export function simulateSingleRun({ dist, seed, maxT, alpha, betConfig }) {
  const rng = createRng(seed);
  const p = createEProcess({ alpha, ...betConfig });
  for (let t = 1; t <= maxT; t++) {
    p.update(scoreFromUniform(rng.next(), dist));
    if (p.stoppedAt !== null) break;
  }
  return { stoppedAt: p.stoppedAt === null ? 0 : p.stoppedAt, e: round12(p.value) };
}

function quantileOfStops(stops, q) {
  // stops: 0 means never stopped (treated as +infinity). Returns an integer or null if the quantile is infinite.
  const NEVER = Number.MAX_SAFE_INTEGER;
  const arr = stops.map((s) => (s === 0 ? NEVER : s)).sort((a, b) => a - b);
  const idx = Math.ceil(q * arr.length) - 1;
  const v = arr[Math.max(0, idx)];
  return v === NEVER ? null : v;
}

export function simulateSingle({ name, betLabel, runs, maxT, alpha, keepFirst }) {
  const dist = DISTS[name];
  const betConfig = BET_CONFIGS[betLabel];
  if (!dist || !betConfig) throw new RangeError(`unknown scenario ${name} / ${betLabel}`);
  const mean = distMean(dist);
  const stops = [];
  const lines = [];
  const firstRuns = [];
  let rejections = 0;
  for (let r = 0; r < runs; r++) {
    const seed = deriveSeed(SEED_BASE, name, betLabel, r);
    const out = simulateSingleRun({ dist, seed, maxT, alpha, betConfig });
    stops.push(out.stoppedAt);
    if (out.stoppedAt > 0) rejections += 1;
    lines.push(`${r}:${out.stoppedAt}:${out.e}`);
    if (r < keepFirst) firstRuns.push({ run: r, stoppedAt: out.stoppedAt, e: out.e });
  }
  const rate = rejections / runs;
  const isNull = mean <= 0;
  const se = Math.sqrt((alpha * (1 - alpha)) / runs);
  return {
    name,
    bet: betLabel,
    kind: isNull ? 'null' : 'effect',
    mean: round12(mean),
    dist,
    runs,
    maxT,
    rejections,
    rate: round12(rate),
    nullBound: isNull ? round12(alpha + 3 * se) : null,
    withinNullBound: isNull ? rate <= alpha + 3 * se : null,
    medianStop: quantileOfStops(stops, 0.5),
    q25Stop: quantileOfStops(stops, 0.25),
    q75Stop: quantileOfStops(stops, 0.75),
    firstRuns,
    digest: digestLines(lines),
  };
}

// Families of claims for the e-BH check. `rho` is the chance that a claim's score on a task reuses the
// task's common uniform (positive dependence between claims); marginals are unchanged.
export const FAMILIES = Object.freeze({
  'mixed-independent': {
    rho: 0,
    claims: ['null-coin', 'null-coin', 'null-ties', 'null-ties', 'null-uniform', 'null-negative', 'effect-0.10', 'effect-0.10', 'effect-0.20', 'effect-0.20'],
  },
  'mixed-dependent': {
    rho: 0.5,
    claims: ['null-coin', 'null-coin', 'null-ties', 'null-ties', 'null-uniform', 'null-negative', 'effect-0.10', 'effect-0.10', 'effect-0.20', 'effect-0.20'],
  },
  'null-and-improve': {
    rho: 0.5,
    claims: ['null-coin', 'null-coin', 'null-uniform', 'null-uniform', 'effect-0.10', 'effect-0.10', 'effect-0.20', 'effect-0.20'],
  },
  'all-improve': { rho: 0, claims: ['effect-0.10', 'effect-0.10', 'effect-0.20', 'effect-0.20'] },
  'one-harmful': { rho: 0, claims: ['effect-0.20', 'effect-0.20', 'effect-0.20', 'harm-0.20'] },
});

export function familySequences({ claimNames, rho, seed, maxT }) {
  const rng = createRng(seed);
  const dists = claimNames.map((n) => DISTS[n]);
  const K = dists.length;
  const seqs = dists.map(() => new Array(maxT));
  for (let t = 0; t < maxT; t++) {
    const common = rng.next();
    for (let k = 0; k < K; k++) {
      const own = rng.next();
      const coin = rng.next();
      const u = coin < rho ? common : own;
      seqs[k][t] = scoreFromUniform(u, dists[k]);
    }
  }
  return seqs;
}

export function simulateFamilyRun({ familyName, seed, maxT, alpha, betConfig }) {
  const fam = FAMILIES[familyName];
  const means = fam.claims.map((n) => distMean(DISTS[n]));
  const seqs = familySequences({ claimNames: fam.claims, rho: fam.rho, seed, maxT });
  const cert = certifyClaims(seqs, { alpha, ...betConfig, stop: 'decided' });
  const impFalse = cert.improve.rejected.filter((k) => means[k] <= 0).length;
  const harmFalse = cert.harm.rejected.filter((k) => means[k] >= 0).length;
  const impTrue = cert.improve.rejected.length - impFalse;
  const nonNullImp = means.filter((m) => m > 0).length;
  // the gate's own verdict rule (the one evaluatePatch uses), not a copy of it
  const verdict = verdictFrom(cert);
  const pass = verdict === VERDICTS.PASS;
  const fail = verdict === VERDICTS.FAIL;
  return {
    stoppedAt: cert.stoppedAt,
    improve: cert.improve.rejected,
    harm: cert.harm.rejected,
    fdpImprove: cert.improve.rejected.length === 0 ? 0 : impFalse / cert.improve.rejected.length,
    fdpHarm: cert.harm.rejected.length === 0 ? 0 : harmFalse / cert.harm.rejected.length,
    tppImprove: nonNullImp === 0 ? null : impTrue / nonNullImp,
    pass,
    fail,
  };
}

function meanAndSe(xs) {
  const n = xs.length;
  let s = 0;
  for (const x of xs) s += x;
  const m = s / n;
  let v = 0;
  for (const x of xs) v += (x - m) * (x - m);
  v = n > 1 ? v / (n - 1) : 0;
  return { mean: m, se: Math.sqrt(v / n) };
}

export function simulateFamily({ familyName, betLabel, runs, maxT, alpha, keepFirst }) {
  const fam = FAMILIES[familyName];
  const betConfig = BET_CONFIGS[betLabel];
  if (!fam || !betConfig) throw new RangeError(`unknown family ${familyName} / ${betLabel}`);
  const means = fam.claims.map((n) => distMean(DISTS[n]));
  const K = means.length;
  const K0improve = means.filter((m) => m <= 0).length;
  const K0harm = means.filter((m) => m >= 0).length;
  const anyNotImproved = K0improve > 0;
  const noneHarmed = means.every((m) => m >= 0);
  const fdpI = [];
  const fdpH = [];
  const tpp = [];
  const stops = [];
  const lines = [];
  const firstRuns = [];
  let passes = 0;
  let fails = 0;
  for (let r = 0; r < runs; r++) {
    const seed = deriveSeed(SEED_BASE, familyName, betLabel, r);
    const out = simulateFamilyRun({ familyName, seed, maxT, alpha, betConfig });
    fdpI.push(out.fdpImprove);
    fdpH.push(out.fdpHarm);
    if (out.tppImprove !== null) tpp.push(out.tppImprove);
    stops.push(out.stoppedAt);
    if (out.pass) passes += 1;
    if (out.fail) fails += 1;
    lines.push(`${r}:${out.stoppedAt}:${out.improve.join(',')}:${out.harm.join(',')}`);
    if (r < keepFirst) firstRuns.push({ run: r, stoppedAt: out.stoppedAt, improve: out.improve, harm: out.harm });
  }
  const fi = meanAndSe(fdpI);
  const fh = meanAndSe(fdpH);
  const pw = tpp.length ? meanAndSe(tpp) : null;
  const sortedStops = stops.slice().sort((a, b) => a - b);
  return {
    name: familyName,
    bet: betLabel,
    rho: fam.rho,
    claims: fam.claims,
    means: means.map(round12),
    K,
    K0improve,
    K0harm,
    runs,
    maxT,
    fdrImprove: round12(fi.mean),
    fdrImproveSe: round12(fi.se),
    fdrImproveBound: round12((alpha * K0improve) / K),
    fdrHarm: round12(fh.mean),
    fdrHarmSe: round12(fh.se),
    fdrHarmBound: round12((alpha * K0harm) / K),
    powerImprove: pw ? round12(pw.mean) : null,
    passRate: round12(passes / runs),
    failRate: round12(fails / runs),
    falsePassRate: anyNotImproved ? round12(passes / runs) : null,
    falseFailRate: noneHarmed ? round12(fails / runs) : null,
    medianStop: sortedStops[Math.ceil(0.5 * runs) - 1],
    firstRuns,
    digest: digestLines(lines),
  };
}

export const DEFAULT_CONFIG = Object.freeze({
  alpha: 0.05,
  single: { runs: 2000, maxT: 1000, keepFirst: 16, names: Object.keys(DISTS).filter((n) => n !== 'harm-0.20'), bets: Object.keys(BET_CONFIGS) },
  family: { runs: 500, maxT: 400, keepFirst: 8, names: Object.keys(FAMILIES), bets: ['agrapa-c0.5'] },
});

export function runAll(config = DEFAULT_CONFIG) {
  const { alpha } = config;
  const single = [];
  for (const betLabel of config.single.bets) {
    for (const name of config.single.names) {
      single.push(simulateSingle({ name, betLabel, runs: config.single.runs, maxT: config.single.maxT, alpha, keepFirst: config.single.keepFirst }));
    }
  }
  const families = [];
  for (const betLabel of config.family.bets) {
    for (const familyName of config.family.names) {
      families.push(simulateFamily({ familyName, betLabel, runs: config.family.runs, maxT: config.family.maxT, alpha, keepFirst: config.family.keepFirst }));
    }
  }
  return {
    schema: 'eve-eval-gate/null-run/v1',
    note: 'Synthetic, seeded data only. Regenerate with: node scripts/null-run.mjs',
    seedBase: SEED_BASE,
    config: {
      alpha,
      single: { runs: config.single.runs, maxT: config.single.maxT, keepFirst: config.single.keepFirst },
      family: { runs: config.family.runs, maxT: config.family.maxT, keepFirst: config.family.keepFirst, stop: 'decided' },
      bets: BET_CONFIGS,
    },
    single,
    families,
  };
}
