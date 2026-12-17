// ebh.mjs: the e-BH procedure (Wang and Ramdas, "False discovery rate control with e-values",
// JRSS-B 84(3):822-852, 2022, arXiv:2009.02824), alone and re-applied as e-processes update.
//
// Base e-BH (the paper's eq. (1)/(5)): with K e-values and e_[k] the k-th largest,
//   k* = max{ k in 1..K : k * e_[k] / K >= 1/alpha }   (max of the empty set = 0),
// and the k* hypotheses with the largest e-values are rejected. Equivalently: reject H_k iff
// e_k >= K / (alpha * k*). This is BH applied to p_k = 1 / e_k.
// Guarantee (the paper's Theorem 2): FDR <= alpha * K0 / K <= alpha, where K0 is the number of true nulls,
// for ARBITRARILY DEPENDENT e-values. No independence assumption is needed.
//
// Sequential use (what runSequentialEBH does), and exactly which guarantee holds:
//   - K e-processes advance in lockstep, one task per claim per step; after each step e-BH is re-applied
//     to their current values.
//   - The value of an e-process at a stopping time is an e-value (optional stopping for a non-negative
//     supermartingale). The stopping rules here ('first', 'all', 'end') are stopping times of the joint
//     data, so at the stop the K values are e-values and the e-BH set reported AT THE STOP has
//     FDR <= alpha * K0 / K, under arbitrary dependence between claims.
//   - NOT covered: the union of all sets e-BH ever rejected along the way. Only report the set at the stop.
//   - Each process is frozen once it reaches K / alpha (a stopping time, so still valid). A frozen value
//     clears every e-BH threshold (the largest is K / alpha), so a claim that reached K / alpha stays
//     rejected at every later look. Claims rejected below K / alpha can drop out at a later look.
//
// Stable API:
//   eBH(eValues, alpha=0.05) -> {K, alpha, kStar, threshold, rejected}   rejected = sorted indices
//   runSequentialEBH(streams, {alpha, bet, c, fraction, direction, stop='end'}) ->
//     {K, alpha, stop, stoppedAt, eValues, kStar, threshold, rejected, rejectedCountByStep}
//   SEQUENTIAL_GUARANTEE (string)

import { checkAlpha, checkScore, createEProcess, DEFAULT_ALPHA } from './eprocess.mjs';

export const SEQUENTIAL_GUARANTEE =
  'The e-BH set reported at the stopping time has FDR <= alpha*K0/K under arbitrary dependence ' +
  '(each e-process value at a stopping time is an e-value; Wang and Ramdas 2022, Theorem 2). ' +
  'The union of sets rejected at earlier looks is not covered.';

export const STOP_RULES = Object.freeze(['end', 'first', 'all']);

export function eBH(eValues, alpha = DEFAULT_ALPHA) {
  checkAlpha(alpha);
  if (!Array.isArray(eValues)) throw new TypeError('eBH: eValues must be an array');
  for (const e of eValues) {
    if (typeof e !== 'number' || Number.isNaN(e) || e < 0) {
      throw new RangeError(`eBH: every e-value must be a non-negative number (got ${String(e)})`);
    }
  }
  const K = eValues.length;
  if (K === 0) return { K: 0, alpha, kStar: 0, threshold: null, rejected: [] };
  const sorted = eValues.slice().sort((a, b) => b - a);
  const target = K / alpha;
  let kStar = 0;
  for (let k = 1; k <= K; k++) {
    if (k * sorted[k - 1] >= target) kStar = k;
  }
  if (kStar === 0) return { K, alpha, kStar: 0, threshold: null, rejected: [] };
  const cut = sorted[kStar - 1];
  const rejected = [];
  for (let i = 0; i < K; i++) if (eValues[i] >= cut) rejected.push(i);
  return { K, alpha, kStar, threshold: K / (alpha * kStar), rejected };
}

export function runSequentialEBH(streams, opts = {}) {
  if (!Array.isArray(streams) || streams.length === 0) throw new TypeError('runSequentialEBH: streams must be a non-empty array of arrays');
  for (const s of streams) {
    if (!Array.isArray(s)) throw new TypeError('runSequentialEBH: each stream must be an array of numbers in [-1, 1]');
    for (const d of s) checkScore(d);
  }
  const alpha = checkAlpha(opts.alpha === undefined ? DEFAULT_ALPHA : opts.alpha);
  const stop = opts.stop === undefined ? 'end' : opts.stop;
  if (!STOP_RULES.includes(stop)) throw new RangeError(`stop must be one of ${STOP_RULES.join(', ')}`);
  const K = streams.length;
  const procOpts = { alpha, bet: opts.bet, c: opts.c, fraction: opts.fraction, direction: opts.direction, freezeAt: K / alpha };
  for (const k of Object.keys(procOpts)) if (procOpts[k] === undefined) delete procOpts[k];
  const procs = streams.map(() => createEProcess(procOpts));
  const maxLen = Math.max(...streams.map((s) => s.length));
  let result = eBH(procs.map((p) => p.value), alpha);
  const rejectedCountByStep = [];
  let stoppedAt = 0;
  for (let t = 1; t <= maxLen; t++) {
    for (let k = 0; k < K; k++) if (t <= streams[k].length) procs[k].update(streams[k][t - 1]);
    result = eBH(procs.map((p) => p.value), alpha);
    rejectedCountByStep.push(result.kStar);
    stoppedAt = t;
    if (stop === 'first' && result.kStar >= 1) break;
    if (stop === 'all' && result.kStar === K) break;
  }
  return {
    K,
    alpha,
    stop,
    stoppedAt,
    eValues: procs.map((p) => p.value),
    kStar: result.kStar,
    threshold: result.threshold,
    rejected: result.rejected,
    rejectedCountByStep,
  };
}
