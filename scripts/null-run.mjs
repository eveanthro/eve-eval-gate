#!/usr/bin/env node
// null-run.mjs: seeded Monte Carlo for the gate. Writes results/null-run.json (synthetic data only).
//   node scripts/null-run.mjs           regenerate the stored file and print a summary
//   node scripts/null-run.mjs --check   recompute and compare with the stored file (exit 1 on any difference)
// The stored file holds no times, paths or machine names, so it is identical on every run.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { runAll, DEFAULT_CONFIG } from '../lib/sim.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, '..', 'results', 'null-run.json');
const check = process.argv.includes('--check');

const t0 = process.hrtime.bigint();
const result = runAll(DEFAULT_CONFIG);
const text = JSON.stringify(result, null, 2) + '\n';
const ms = Number((process.hrtime.bigint() - t0) / 1000000n);

function pct(x) {
  return x === null ? '-' : (100 * x).toFixed(2) + '%';
}

console.log(`alpha ${result.config.alpha}; single runs ${result.config.single.runs} x maxT ${result.config.single.maxT}; family runs ${result.config.family.runs} x maxT ${result.config.family.maxT}`);
console.log('single e-process (direction improve):');
for (const s of result.single) {
  const bound = s.nullBound === null ? '' : ` (bound ${pct(s.nullBound)}, ${s.withinNullBound ? 'within' : 'OVER'})`;
  console.log(`  ${s.bet.padEnd(12)} ${s.name.padEnd(14)} mean ${String(s.mean).padStart(5)}  rejected ${pct(s.rate).padStart(7)}${bound}  median stop ${s.medianStop ?? 'never'}`);
}
console.log('families (gate rule: two e-BH families, stop when all decided or data ends):');
for (const f of result.families) {
  console.log(`  ${f.name.padEnd(18)} K ${f.K} rho ${f.rho}  FDR improve ${pct(f.fdrImprove)} (bound ${pct(f.fdrImproveBound)})  FDR harm ${pct(f.fdrHarm)}  power ${pct(f.powerImprove)}  pass ${pct(f.passRate)}  fail ${pct(f.failRate)}  median stop ${f.medianStop}`);
}
console.log(`computed in ${ms} ms`);

if (check) {
  const stored = readFileSync(outPath, 'utf8');
  if (stored !== text) {
    console.error('CHECK FAILED: recomputed results differ from results/null-run.json');
    process.exit(1);
  }
  console.log('check: recomputed results match results/null-run.json byte for byte');
} else {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, text);
  console.log('wrote results/null-run.json');
}
