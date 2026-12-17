#!/usr/bin/env node
// demo.mjs: runs the gate on five synthetic patches, one per verdict, and one prediction-powered estimate.
// Everything is seeded and synthetic. Usage: node scripts/demo.mjs
import { evaluatePatch } from '../lib/gate.mjs';
import { ppiMean, classicalMean } from '../lib/ppi.mjs';
import { createRng } from '../lib/rng.mjs';

const rng = createRng('eve-eval-gate/demo/v1');

// paired score difference per task: +1 only the patch passes, -1 only the base passes, 0 both or neither
function scores(n, pPlus, pMinus) {
  return Array.from({ length: n }, () => {
    const u = rng.next();
    return u < pMinus ? -1 : u < 1 - pPlus ? 0 : 1;
  });
}

const green = { testsRun: 240, testsFailed: 0 };
const caught = [{ id: 'mutant-off-by-one', caught: true }, { id: 'mutant-skip-check', caught: true }, { id: 'mutant-swap-args', caught: true }];

const cases = [
  {
    label: 'a real improvement on both claims',
    input: { patchId: 'patch-good', base: green, mutants: caught, claims: [{ id: 'reasoning', scores: scores(400, 0.3, 0.1) }, { id: 'tool-use', scores: scores(400, 0.28, 0.1) }] },
  },
  {
    label: 'helps one claim, hurts the other',
    input: { patchId: 'patch-tradeoff', base: green, mutants: caught, claims: [{ id: 'reasoning', scores: scores(400, 0.3, 0.1) }, { id: 'tool-use', scores: scores(400, 0.1, 0.3) }] },
  },
  {
    label: 'no real effect',
    input: { patchId: 'patch-null', base: green, mutants: caught, claims: [{ id: 'reasoning', scores: scores(400, 0.2, 0.2) }] },
  },
  {
    label: 'base already red before the patch',
    input: { patchId: 'patch-on-red', base: { testsRun: 240, testsFailed: 4 }, mutants: caught, claims: [{ id: 'reasoning', scores: scores(400, 0.3, 0.1) }] },
  },
  {
    label: 'the run missed a planted breakage',
    input: { patchId: 'patch-blind-run', base: green, mutants: [...caught.slice(0, 2), { id: 'mutant-swap-args', caught: false }], claims: [{ id: 'reasoning', scores: scores(400, 0.3, 0.1) }] },
  },
];

for (const c of cases) {
  const r = evaluatePatch(c.input);
  console.log(`${r.verdict.padEnd(16)} ${c.input.patchId.padEnd(16)} ${c.label}`);
  for (const reason of r.certificate.reasons) console.log(`${' '.repeat(17)}- ${reason}`);
  if (r.certificate.evaluated) {
    for (const cl of r.certificate.claims) {
      console.log(`${' '.repeat(17)}  ${cl.id}: used ${cl.used} tasks, mean D ${cl.meanD}, e(improve) ${cl.eImprove}, e(harm) ${cl.eHarm}, certified ${cl.certified}`);
    }
  }
  console.log(`${' '.repeat(17)}  certificate sha256 ${r.sha256}`);
}

// Prediction-powered estimate of a pass rate: 150 gold-scored tasks, 3,000 tasks scored only by two cheap judges.
const draw = () => {
  const y = rng.next() < 0.62 ? 1 : 0;
  const judgeA = rng.next() < 0.85 ? y : 1 - y; // agrees with the gold score 85% of the time
  const judgeB = 0.6 * y + 0.4 * rng.next(); // a noisy graded judge
  return { y, judgeA, judgeB };
};
const gold = Array.from({ length: 150 }, draw);
const rest = Array.from({ length: 3000 }, draw);
const y = gold.map((o) => o.y);
const cls = classicalMean(y, { alpha: 0.1 });
const pp = ppiMean({ y, fLabeled: gold.map((o) => [o.judgeA, o.judgeB]), fUnlabeled: rest.map((o) => [o.judgeA, o.judgeB]), alpha: 0.1 });
const fmt = (r) => `${r.estimate.toFixed(3)} [${r.lower.toFixed(3)}, ${r.upper.toFixed(3)}]`;
console.log('\npass-rate estimate, 90% CLT interval (true synthetic rate 0.62):');
console.log(`  gold labels only (n=150):                 ${fmt(cls)}`);
console.log(`  multi-predictor PPI++ (n=150, N=3000):    ${fmt(pp)}  lambda ${pp.lambda.map((v) => v.toFixed(3)).join(', ')}`);
