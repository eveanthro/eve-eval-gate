// Checks the committed results/null-run.json: recomputes the whole file and compares it byte for byte
// (so every number in the README tables is checked), replays the stored seeds, and checks the stored
// aggregates against their bounds. The test never rewrites the file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deriveSeed } from '../lib/rng.mjs';
import { DISTS, BET_CONFIGS, SEED_BASE, simulateSingleRun, simulateFamilyRun, simulateSingle, runAll, DEFAULT_CONFIG } from '../lib/sim.mjs';

const storedText = readFileSync(fileURLToPath(new URL('../results/null-run.json', import.meta.url)), 'utf8');
const stored = JSON.parse(storedText);
const alpha = stored.config.alpha;

test('whole file recomputed: runAll(DEFAULT_CONFIG) equals results/null-run.json byte for byte (a few seconds)', () => {
  // the same text scripts/null-run.mjs writes; any edit to a stored rate, PASS rate or stop is caught here
  const text = JSON.stringify(runAll(DEFAULT_CONFIG), null, 2) + '\n';
  assert.ok(text === storedText, 'recomputed Monte Carlo differs from results/null-run.json (run npm run null-run:check for a summary)');
});

test('stored file: schema, seed base and coverage of scenarios', () => {
  assert.equal(stored.schema, 'eve-eval-gate/null-run/v1');
  assert.equal(stored.seedBase, SEED_BASE);
  assert.equal(stored.config.single.runs, 2000);
  assert.ok(stored.single.length >= 10);
  assert.ok(stored.families.length >= 4);
});

test('replay: the first stored seeds of every single-process scenario give the stored results', () => {
  const { maxT } = stored.config.single;
  for (const s of stored.single) {
    assert.ok(s.firstRuns.length > 0);
    for (const fr of s.firstRuns) {
      const seed = deriveSeed(SEED_BASE, s.name, s.bet, fr.run);
      const out = simulateSingleRun({ dist: DISTS[s.name], seed, maxT, alpha, betConfig: BET_CONFIGS[s.bet] });
      assert.deepEqual(out, { stoppedAt: fr.stoppedAt, e: fr.e }, `${s.bet} ${s.name} run ${fr.run}`);
    }
  }
});

test('replay: the first stored seeds of every family give the stored e-BH sets', () => {
  const { maxT } = stored.config.family;
  for (const f of stored.families) {
    for (const fr of f.firstRuns) {
      const seed = deriveSeed(SEED_BASE, f.name, f.bet, fr.run);
      const out = simulateFamilyRun({ familyName: f.name, seed, maxT, alpha, betConfig: BET_CONFIGS[f.bet] });
      assert.deepEqual({ stoppedAt: out.stoppedAt, improve: out.improve, harm: out.harm }, { stoppedAt: fr.stoppedAt, improve: fr.improve, harm: fr.harm }, `${f.name} run ${fr.run}`);
    }
  }
});

test('one whole scenario recomputed: same digest over all 2,000 runs', () => {
  const s = stored.single.find((x) => x.name === 'null-coin' && x.bet === 'agrapa-c0.5');
  const again = simulateSingle({ name: s.name, betLabel: s.bet, runs: s.runs, maxT: s.maxT, alpha, keepFirst: 0 });
  assert.equal(again.digest, s.digest);
  assert.equal(again.rejections, s.rejections);
});

test('stored aggregates: null rates, FDR and gate error rates stay within their bounds', () => {
  for (const s of stored.single) {
    if (s.kind !== 'null') continue;
    const b = alpha + 3 * Math.sqrt((alpha * (1 - alpha)) / s.runs);
    assert.ok(s.rate <= b, `${s.bet} ${s.name} rate ${s.rate} > ${b}`);
    assert.equal(s.withinNullBound, true);
  }
  for (const f of stored.families) {
    assert.ok(f.fdrImprove <= f.fdrImproveBound + 3 * f.fdrImproveSe + 1e-12, `${f.name} improve FDR`);
    assert.ok(f.fdrHarm <= f.fdrHarmBound + 3 * f.fdrHarmSe + 1e-12, `${f.name} harm FDR`);
    const b = alpha + 3 * Math.sqrt((alpha * (1 - alpha)) / f.runs);
    if (f.falsePassRate !== null) assert.ok(f.falsePassRate <= b, `${f.name} false PASS ${f.falsePassRate}`);
    if (f.falseFailRate !== null) assert.ok(f.falseFailRate <= b, `${f.name} false FAIL ${f.falseFailRate}`);
  }
});
