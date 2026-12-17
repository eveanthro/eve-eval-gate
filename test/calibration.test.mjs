// Calibration on fresh seeds (a different seed base from results/null-run.json).
// Rule: an empirical error rate must stay <= alpha + 3 standard errors, SE = sqrt(alpha (1 - alpha) / runs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveSeed } from '../lib/rng.mjs';
import { DISTS, BET_CONFIGS, simulateSingleRun, familySequences, distMean } from '../lib/sim.mjs';
import { evaluatePatch, VERDICTS } from '../lib/gate.mjs';

const ALPHA = 0.05;
const bound = (runs) => ALPHA + 3 * Math.sqrt((ALPHA * (1 - ALPHA)) / runs);

function rejectionRate(name, betLabel, runs, maxT) {
  let hits = 0;
  for (let r = 0; r < runs; r++) {
    const seed = deriveSeed('calibration-test', name, betLabel, r);
    if (simulateSingleRun({ dist: DISTS[name], seed, maxT, alpha: ALPHA, betConfig: BET_CONFIGS[betLabel] }).stoppedAt > 0) hits += 1;
  }
  return hits / runs;
}

test('anytime false-positive rate under the null stays within alpha + 3 SE', () => {
  const runs = 600;
  for (const betLabel of Object.keys(BET_CONFIGS)) {
    for (const name of ['null-coin', 'null-ties', 'null-uniform', 'null-negative']) {
      const rate = rejectionRate(name, betLabel, runs, 400);
      assert.ok(rate <= bound(runs), `${betLabel} ${name}: ${rate} > ${bound(runs)}`);
    }
  }
});

test('power sanity: a clear improvement (mean 0.2) is certified almost always', () => {
  assert.ok(rejectionRate('effect-0.20', 'agrapa-c0.5', 200, 400) >= 0.95);
});

// Runs the shipped gate itself (evaluatePatch), not a copy of its verdict rule.
function gateRates(claimNames, rho, runs, maxT) {
  let pass = 0;
  let fail = 0;
  for (let r = 0; r < runs; r++) {
    const seqs = familySequences({ claimNames, rho, seed: deriveSeed('calibration-gate', claimNames.join('+'), r), maxT });
    const out = evaluatePatch({
      patchId: `calibration-${r}`,
      alpha: ALPHA,
      base: { testsRun: 1, testsFailed: 0 },
      mutants: [{ id: 'planted-1', caught: true }],
      claims: seqs.map((scores, k) => ({ id: `claim-${k}`, scores })),
    }, { stop: 'decided' });
    if (out.verdict === VERDICTS.FAIL) fail += 1;
    else if (out.verdict === VERDICTS.PASS) pass += 1;
  }
  return { pass: pass / runs, fail: fail / runs };
}

test('gate level: P(PASS) <= alpha when one claim does not improve; P(FAIL) <= alpha when nothing is harmed', () => {
  const runs = 300;
  const oneNull = ['null-coin', 'effect-0.20', 'effect-0.20'];
  assert.ok(oneNull.some((n) => distMean(DISTS[n]) <= 0));
  const a = gateRates(oneNull, 0.5, runs, 300);
  assert.ok(a.pass <= bound(runs), `false PASS rate ${a.pass}`);
  assert.ok(a.fail <= bound(runs), `false FAIL rate ${a.fail}`);
  const allNull = ['null-coin', 'null-uniform', 'null-ties'];
  const b = gateRates(allNull, 0, runs, 300);
  assert.ok(b.pass <= bound(runs) && b.fail <= bound(runs), `all-null pass ${b.pass} fail ${b.fail}`);
  // power sanity for the same path: when every claim clearly improves, the gate does PASS
  const allGood = gateRates(['effect-0.20', 'effect-0.20'], 0, 100, 300);
  assert.ok(allGood.pass >= 0.9, `all-improve PASS rate ${allGood.pass}`);
});
