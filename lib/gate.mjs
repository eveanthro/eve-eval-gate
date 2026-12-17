// gate.mjs: the verdict a self-improving system should get before one of its own patches is accepted.
//
// The checks run in this order, and an earlier one decides before a later one is looked at:
//   1. Green base first. If the untouched base fails its own tests, or was not measured, the gate
//      refuses to judge: REFUSE-RED-BASE. A red base says little about the patch, so this is not FAIL.
//   2. Planted mutants. The run must catch every breakage planted to test it (at least one). If it
//      misses one, or none were planted, the run is not trusted: UNTRUSTED-GATE.
//   3. Taint exclusion. Scores flagged `tainted: true` are left out of every count and test. Flags must be
//      set for reasons that do not depend on the score itself (for example a known-bad run window).
//      A tainted score keeps its position: that claim simply skips that step, so step t is task position t
//      for every claim and the claims stay aligned.
//   4. Sequential certification. Per claim, two one-sided e-processes run over the untainted paired score
//      differences D in [-1, 1], in the order the tasks were scored:
//        improve: H0 mean D <= 0      harm: H0 mean D >= 0
//      All claims advance in lockstep, one task position per step. After each step e-BH is applied to the
//      improve family and, separately, to the harm family. The run stops when every claim is decided
//      (rejected in one family) or the data ends (stop 'decided', the default), or only when the data ends
//      (stop 'end'). Each e-process freezes at K/alpha. Scores after the stop are not used by the verdict.
//      Verdicts (verdictFrom): FAIL if any harm is certified; else PASS if every claim's improvement is
//      certified; else INCONCLUSIVE.
//
// Guarantees (claims, options and task order fixed before any score is seen, each D in [-1, 1], H0 read as
// a conditional mean given the past):
//   - P(PASS) <= alpha whenever at least one claim does not improve. PASS needs every improve e-value at
//     the stop to be >= 1/alpha (e-BH with all K rejected has threshold 1/alpha), and for one fixed true
//     null that happens with probability <= alpha (Ville / Markov).
//   - P(FAIL) <= alpha whenever no claim is harmed: under the global null, FDR equals the chance of any
//     rejection, and e-BH bounds it by alpha.
//   - Within each family (improve, harm) separately, the expected share of false certifications is
//     <= alpha*K0/K (e-BH at a stopping time, arbitrary dependence). Pooled over both families the bound
//     is only 2*alpha.
//
// Output: a certificate (plain object), its canonical JSON (keys sorted at every level, no whitespace,
// numbers rounded to 12 significant digits, non-finite numbers refused) and the sha256 of that JSON.
// Nothing time-dependent goes into it, so the same input always gives the same sha256. The certificate
// also holds inputsSha256, the sha256 of canonicalInputJSON(input), so whoever holds the inputs can
// check they are the ones the certificate was made from.
// The sha256 detects accidental change only. It is not a signature and not a proof: anyone can write a
// certificate and its hash by hand. To check a verdict, re-run the gate on the stored inputs
// (recheckCertificate does this).
//
// Stable API:
//   VERDICTS, CERTIFICATE_SCHEMA, GATE_GUARANTEES
//   evaluatePatch(input, {bet, c, fraction, stop}) -> {verdict, accept, certificate, json, sha256}
//   certifyClaims(sequences, {alpha, bet, c, fraction, stop}) ->
//     {K, alpha, stop, stoppedAt, improve, harm, claims:[{n, sum, eImprove, eHarm}]}
//   verdictFrom(certifyClaimsResult) -> 'FAIL' | 'PASS' | 'INCONCLUSIVE'   (the gate's one verdict rule)
//   canonicalJSON(value) -> string      sha256Hex(string) -> hex      canonicalInputJSON(input) -> string
//   verifyCertificate(json, sha256) -> boolean   (intact and self-consistent; NOT proof of the verdict)
//   recheckCertificate(json, input) -> boolean   (re-runs the gate on input with the certificate's method)
//
// Input of evaluatePatch:
//   { patchId: 'name',  alpha: 0.05 (optional),
//     base: { testsRun: 120, testsFailed: 0 },
//     mutants: [ { id: 'm1', caught: true }, ... ],
//     claims: [ { id: 'claim-a', scores: [ 0.5, -1, { d: 1, tainted: true, task: 't7' }, ... ] }, ... ] }
// Arrays with holes (for example new Array(3), or [1, , 1]) are refused, like any other malformed entry.
// Task ids, when given, must be unique within a claim. Options c and fraction must have at most 12
// significant digits, so the certificate records the method exactly.

import { createHash } from 'node:crypto';
import { checkAlpha, checkScore, createEProcess, DEFAULT_ALPHA, DEFAULT_C } from './eprocess.mjs';
import { eBH } from './ebh.mjs';

export const CERTIFICATE_SCHEMA = 'eve-eval-gate/certificate/v2';

export const VERDICTS = Object.freeze({
  PASS: 'PASS',
  FAIL: 'FAIL',
  INCONCLUSIVE: 'INCONCLUSIVE',
  REFUSE_RED_BASE: 'REFUSE-RED-BASE',
  UNTRUSTED_GATE: 'UNTRUSTED-GATE',
});

export const GATE_GUARANTEES = Object.freeze([
  'P(PASS) <= alpha when at least one claim does not improve (every improve e-value >= 1/alpha at the stop; Ville).',
  'P(FAIL) <= alpha when no claim is harmed (e-BH on the harm family; FDR equals FWER under the global null).',
  'Expected share of false certifications in each family <= alpha*K0/K (e-BH at a stopping time; Wang and Ramdas 2022, Theorem 2).',
  'Assumes: D in [-1,1]; claims, options and task order fixed before any score is seen; null read as E[D_t | past] <= 0 (improve) or >= 0 (harm); taint flags independent of scores.',
  'Not covered: the inputs themselves (base result, mutant results and taint flags are trusted as given); scores after the stop (not used); the sha256 detects accidental change only and is not a signature.',
]);

const STOP_RULES = ['decided', 'end'];
const ID_RE = /^[A-Za-z0-9._:/-]{1,120}$/;

// ---------- canonical JSON and hashing ----------

function round12(x) {
  if (Number.isInteger(x)) return x;
  return Number(x.toPrecision(12));
}

// round = true: numbers rounded to 12 significant digits (the certificate's format).
// round = false: numbers at full precision, as JSON.stringify writes them (the input digest's format).
function canonicalize(value, round) {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('canonicalJSON: non-finite numbers are not allowed');
    const r = round ? round12(value) : value;
    return JSON.stringify(Object.is(r, -0) ? 0 : r);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    // Array.from visits holes (as undefined), so an array with holes is refused instead of skipped
    return '[' + Array.from(value, (v) => {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') throw new TypeError('canonicalJSON: arrays may not hold undefined, holes, functions or symbols');
      return canonicalize(v, round);
    }).join(',') + ']';
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return '{' + keys.map((k) => {
      const v = value[k];
      if (typeof v === 'function' || typeof v === 'symbol') throw new TypeError('canonicalJSON: functions and symbols are not allowed');
      return JSON.stringify(k) + ':' + canonicalize(v, round);
    }).join(',') + '}';
  }
  throw new TypeError(`canonicalJSON: unsupported type ${typeof value}`);
}

export function canonicalJSON(value) {
  return canonicalize(value, true);
}

export function sha256Hex(str) {
  if (typeof str !== 'string') throw new TypeError('sha256Hex: expected a string');
  return createHash('sha256').update(str, 'utf8').digest('hex');
}

const HEX64 = /^[0-9a-f]{64}$/;
const EVALUATED_VERDICTS = [VERDICTS.PASS, VERDICTS.FAIL, VERDICTS.INCONCLUSIVE];

// Checks that a certificate is intact (its sha256 matches), in canonical form, of this schema, and
// self-consistent. This detects accidental change only: it is NOT proof that the gate gave this verdict,
// because anyone can write a consistent certificate and hash it. To check the verdict, use recheckCertificate.
export function verifyCertificate(json, sha256) {
  if (typeof json !== 'string' || typeof sha256 !== 'string') return false;
  if (sha256Hex(json) !== sha256) return false;
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (parsed.schema !== CERTIFICATE_SCHEMA) return false;
  if (canonicalJSON(parsed) !== json) return false;
  if (!Object.values(VERDICTS).includes(parsed.verdict)) return false;
  if (parsed.accept !== (parsed.verdict === VERDICTS.PASS)) return false;
  if (parsed.evaluated !== EVALUATED_VERDICTS.includes(parsed.verdict)) return false;
  if (typeof parsed.inputsSha256 !== 'string' || !HEX64.test(parsed.inputsSha256)) return false;
  return true;
}

// Re-runs the gate on `input` with the method recorded in the certificate and compares the result byte for
// byte. True only if these inputs, under that method, give exactly this certificate.
export function recheckCertificate(json, input) {
  if (typeof json !== 'string') return false;
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || parsed.schema !== CERTIFICATE_SCHEMA) return false;
  const m = parsed.method;
  if (!m || typeof m !== 'object') return false;
  const opts = { bet: m.bet, stop: m.stop };
  if (m.c !== undefined) opts.c = m.c;
  if (m.fraction !== undefined) opts.fraction = m.fraction;
  try {
    return evaluatePatch(input, opts).json === json;
  } catch {
    return false;
  }
}

// ---------- sequential certification ----------

// e-BH cut without allocation (same rule as ebh.mjs eBH): returns the smallest rejected e-value, or Infinity
// when nothing is rejected. A claim is rejected iff its value >= the cut. `scratch` is a Float64Array of size K.
function eBHCut(values, alpha, scratch) {
  const K = values.length;
  for (let i = 0; i < K; i++) {
    const v = values[i];
    let j = i - 1;
    while (j >= 0 && scratch[j] < v) {
      scratch[j + 1] = scratch[j];
      j--;
    }
    scratch[j + 1] = v;
  }
  const target = K / alpha;
  let kStar = 0;
  for (let k = 1; k <= K; k++) if (k * scratch[k - 1] >= target) kStar = k;
  return kStar === 0 ? Infinity : scratch[kStar - 1];
}

export function certifyClaims(sequences, opts = {}) {
  return certifyCore(sequences, opts, false);
}

// The gate's one verdict rule, shared by evaluatePatch and the Monte Carlo in sim.mjs.
export function verdictFrom(cert) {
  if (!cert || typeof cert !== 'object' || !cert.improve || !cert.harm || !Number.isInteger(cert.K)) {
    throw new TypeError('verdictFrom: expected the result of certifyClaims');
  }
  if (cert.harm.kStar > 0) return VERDICTS.FAIL;
  if (cert.improve.kStar === cert.K) return VERDICTS.PASS;
  return VERDICTS.INCONCLUSIVE;
}

// allowSkip: a null entry means "this claim skips this step" (a tainted score keeps its position).
// The public certifyClaims does not allow it, so there a null throws like any other non-score.
function certifyCore(sequences, opts, allowSkip) {
  if (!Array.isArray(sequences) || sequences.length === 0) throw new TypeError('certifyClaims: sequences must be a non-empty array of arrays');
  for (const s of sequences) {
    if (!Array.isArray(s)) throw new TypeError('certifyClaims: each sequence must be an array of numbers in [-1, 1]');
    for (const d of s) if (!(allowSkip && d === null)) checkScore(d);
  }
  const alpha = checkAlpha(opts.alpha === undefined ? DEFAULT_ALPHA : opts.alpha);
  const stop = opts.stop === undefined ? 'decided' : opts.stop;
  if (!STOP_RULES.includes(stop)) throw new RangeError(`stop must be one of ${STOP_RULES.join(', ')}`);
  const K = sequences.length;
  const base = { alpha, bet: opts.bet, c: opts.c, fraction: opts.fraction, freezeAt: K / alpha };
  for (const k of Object.keys(base)) if (base[k] === undefined) delete base[k];
  const imp = sequences.map(() => createEProcess({ ...base, direction: 'improve' }));
  const harm = sequences.map(() => createEProcess({ ...base, direction: 'harm' }));
  const sums = new Array(K).fill(0);
  const used = new Array(K).fill(0);
  const vImp = new Float64Array(K).fill(1);
  const vHarm = new Float64Array(K).fill(1);
  const scratch = new Float64Array(K);
  const maxLen = Math.max(...sequences.map((s) => s.length));
  let stoppedAt = 0;
  for (let t = 1; t <= maxLen; t++) {
    for (let k = 0; k < K; k++) {
      if (t > sequences[k].length) continue;
      const d = sequences[k][t - 1];
      if (d === null) continue; // skipped step (only reachable with allowSkip)
      vImp[k] = imp[k].update(d);
      vHarm[k] = harm[k].update(d);
      sums[k] += d;
      used[k] += 1;
    }
    stoppedAt = t;
    if (stop === 'decided') {
      const cutImp = eBHCut(vImp, alpha, scratch);
      const cutHarm = eBHCut(vHarm, alpha, scratch);
      let decided = 0;
      for (let k = 0; k < K; k++) if (vImp[k] >= cutImp || vHarm[k] >= cutHarm) decided++;
      if (decided === K) break;
    }
  }
  // the reported sets come from the plain eBH at the stop
  const rImp = eBH(Array.from(vImp), alpha);
  const rHarm = eBH(Array.from(vHarm), alpha);
  return {
    K,
    alpha,
    stop,
    stoppedAt,
    improve: { kStar: rImp.kStar, threshold: rImp.threshold, rejected: rImp.rejected },
    harm: { kStar: rHarm.kStar, threshold: rHarm.threshold, rejected: rHarm.rejected },
    claims: sequences.map((_, k) => ({ n: used[k], sum: sums[k], eImprove: imp[k].value, eHarm: harm[k].value })),
  };
}

// ---------- input validation ----------

function checkId(id, what) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new TypeError(`${what} must be a string of 1-120 characters from [A-Za-z0-9._:/-]`);
  return id;
}

function checkCount(x, what) {
  if (!Number.isInteger(x) || x < 0) throw new TypeError(`${what} must be a non-negative integer`);
  return x;
}

function normalizeScore(s, where) {
  if (typeof s === 'number') return { d: checkScore(s), tainted: false };
  if (s === null || typeof s !== 'object' || Array.isArray(s)) throw new TypeError(`${where}: a score is a number or {d, tainted?, task?} (holes in the array are refused too)`);
  checkScore(s.d);
  if (s.tainted !== undefined && typeof s.tainted !== 'boolean') throw new TypeError(`${where}: tainted must be true or false`);
  const out = { d: s.d, tainted: s.tainted === true };
  if (s.task !== undefined) out.task = checkId(s.task, `${where}: task`);
  return out;
}

// Every array is walked with Array.from, which visits holes (as undefined), so an array with holes
// (new Array(2), [ , x]) throws here instead of being silently skipped by map or filter.
function readInput(input) {
  if (input === null || typeof input !== 'object') throw new TypeError('evaluatePatch: input must be an object');
  const patchId = checkId(input.patchId, 'patchId');
  const alpha = checkAlpha(input.alpha === undefined ? DEFAULT_ALPHA : input.alpha);
  const b = input.base;
  if (b === null || typeof b !== 'object') throw new TypeError('base must be {testsRun, testsFailed}');
  const testsRun = checkCount(b.testsRun, 'base.testsRun');
  const testsFailed = checkCount(b.testsFailed, 'base.testsFailed');
  if (testsFailed > testsRun) throw new RangeError('base.testsFailed cannot exceed base.testsRun');
  if (!Array.isArray(input.mutants)) throw new TypeError('mutants must be an array of {id, caught}');
  const seenM = new Set();
  const mutants = Array.from(input.mutants, (m, i) => {
    if (m === null || typeof m !== 'object') throw new TypeError(`mutants[${i}] must be {id, caught} (holes in the array are refused too)`);
    checkId(m.id, `mutants[${i}].id`);
    if (typeof m.caught !== 'boolean') throw new TypeError(`mutants[${i}].caught must be true or false`);
    if (seenM.has(m.id)) throw new RangeError(`duplicate mutant id ${m.id}`);
    seenM.add(m.id);
    return { id: m.id, caught: m.caught };
  });
  if (!Array.isArray(input.claims) || input.claims.length === 0) throw new TypeError('claims must be a non-empty array of {id, scores}');
  const seenC = new Set();
  const claims = Array.from(input.claims, (c, i) => {
    if (c === null || typeof c !== 'object') throw new TypeError(`claims[${i}] must be {id, scores} (holes in the array are refused too)`);
    checkId(c.id, `claims[${i}].id`);
    if (seenC.has(c.id)) throw new RangeError(`duplicate claim id ${c.id}`);
    seenC.add(c.id);
    if (!Array.isArray(c.scores)) throw new TypeError(`claims[${i}].scores must be an array`);
    const seenT = new Set();
    const scores = Array.from(c.scores, (s, j) => {
      const n = normalizeScore(s, `claims[${i}].scores[${j}]`);
      if (n.task !== undefined) {
        if (seenT.has(n.task)) throw new RangeError(`claims[${i}]: duplicate task id ${n.task}`);
        seenT.add(n.task);
      }
      return n;
    });
    return { id: c.id, scores };
  });
  return { patchId, alpha, base: { testsRun, testsFailed }, mutants, claims };
}

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// The normalized input in canonical JSON at full precision: claims and mutants sorted by id (their order
// does not change the verdict), every score written as {d, tainted, task?} in its scored order, alpha
// filled in. Its sha256 is the certificate's inputsSha256. Throws on bad input, like evaluatePatch.
function canonicalInputOf(inp) {
  return canonicalize({
    patchId: inp.patchId,
    alpha: inp.alpha,
    base: inp.base,
    mutants: inp.mutants.slice().sort(byId),
    claims: inp.claims.slice().sort(byId),
  }, false);
}

export function canonicalInputJSON(input) {
  return canonicalInputOf(readInput(input));
}

function readOptions(opts) {
  if (opts === null || typeof opts !== 'object') throw new TypeError('options must be an object');
  const bet = opts.bet === undefined ? 'agrapa' : opts.bet;
  const out = { bet, stop: opts.stop === undefined ? 'decided' : opts.stop };
  if (bet === 'agrapa') out.c = opts.c === undefined ? DEFAULT_C : opts.c;
  else out.fraction = opts.fraction;
  if (!STOP_RULES.includes(out.stop)) throw new RangeError(`stop must be one of ${STOP_RULES.join(', ')}`);
  // let createEProcess validate bet, c and fraction
  createEProcess({ bet: out.bet, c: out.c, fraction: out.fraction });
  // the certificate rounds numbers to 12 significant digits; refuse a c or fraction it could not record
  // exactly, so that re-running with the recorded method (recheckCertificate) bets exactly the same way
  for (const k of ['c', 'fraction']) {
    if (out[k] !== undefined && round12(out[k]) !== out[k]) {
      throw new RangeError(`${k} must have at most 12 significant digits, so the certificate records it exactly (got ${out[k]})`);
    }
  }
  return out;
}

// ---------- the gate ----------

export function evaluatePatch(input, opts = {}) {
  const inp = readInput(input);
  const method = readOptions(opts);
  const { alpha } = inp;
  const reasons = [];

  const green = inp.base.testsRun > 0 && inp.base.testsFailed === 0;
  const missed = inp.mutants.filter((m) => !m.caught).map((m) => m.id).sort();
  const trusted = inp.mutants.length >= 1 && missed.length === 0;

  // positions are kept: a tainted score becomes null, so that claim skips that step and step t stays task t
  const positioned = inp.claims.map((c) => c.scores.map((s) => (s.tainted ? null : s.d)));
  const keptPer = inp.claims.map((c) => c.scores.filter((s) => !s.tainted).length);
  const excludedPer = inp.claims.map((c, k) => c.scores.length - keptPer[k]);
  const taint = {
    kept: keptPer.reduce((a, x) => a + x, 0),
    excluded: excludedPer.reduce((a, x) => a + x, 0),
  };

  let verdict;
  let evaluated = false;
  let claims = [];
  let ebh = null;
  let stoppedAt = 0;

  if (!green) {
    verdict = VERDICTS.REFUSE_RED_BASE;
    if (inp.base.testsRun === 0) reasons.push('base-not-measured: the untouched base ran no tests');
    else reasons.push(`base-red: ${inp.base.testsFailed} of ${inp.base.testsRun} base tests fail before the patch`);
    reasons.push('refused: a red base says little about the patch, so no verdict on it is given');
  } else if (!trusted) {
    verdict = VERDICTS.UNTRUSTED_GATE;
    if (inp.mutants.length === 0) reasons.push('no-planted-mutants: the run has no proof it can catch a breakage');
    else reasons.push(`missed-mutants: ${missed.length} of ${inp.mutants.length} planted breakages were not caught (${missed.join(', ')})`);
    reasons.push('refused: an untrusted run gives no verdict on the patch');
  } else {
    evaluated = true;
    const cert = certifyCore(positioned, { alpha, bet: method.bet, c: method.c, fraction: method.fraction, stop: method.stop }, true);
    stoppedAt = cert.stoppedAt;
    const impSet = new Set(cert.improve.rejected);
    const harmSet = new Set(cert.harm.rejected);
    const unusedNotes = [];
    claims = inp.claims.map((c, k) => {
      const s = cert.claims[k];
      let certified = 'none';
      if (harmSet.has(k)) certified = 'harm';
      else if (impSet.has(k)) certified = 'improve';
      let keptSum = 0;
      let unusedN = 0;
      let unusedSum = 0;
      positioned[k].forEach((d, i) => {
        if (d === null) return;
        keptSum += d;
        if (i + 1 > stoppedAt) {
          unusedN += 1;
          unusedSum += d;
        }
      });
      // information only: the verdict never looks at scores after the stop
      const unusedMean = unusedN > 0 ? unusedSum / unusedN : 0;
      if ((certified === 'improve' && unusedMean < -1e-12) || (certified === 'harm' && unusedMean > 1e-12)) {
        unusedNotes.push({
          id: c.id,
          text: `warning-unused-scores: ${c.id}: the ${unusedN} untainted scores after the stop have mean D ${round12(unusedMean)}, the opposite sign of its certified ${certified}; the verdict does not use them, but check that the task order was fixed before scoring`,
        });
      }
      return {
        id: c.id,
        kept: keptPer[k],
        excluded: excludedPer[k],
        used: s.n,
        meanD: s.n > 0 ? s.sum / s.n : null,
        keptMeanD: keptPer[k] > 0 ? keptSum / keptPer[k] : null,
        eImprove: s.eImprove,
        eHarm: s.eHarm,
        certified,
      };
    });
    const idOf = (k) => inp.claims[k].id;
    ebh = {
      improve: { kStar: cert.improve.kStar, threshold: cert.improve.threshold, certified: cert.improve.rejected.map(idOf).sort() },
      harm: { kStar: cert.harm.kStar, threshold: cert.harm.threshold, certified: cert.harm.rejected.map(idOf).sort() },
    };
    const K = inp.claims.length;
    verdict = verdictFrom(cert);
    if (verdict === VERDICTS.FAIL) {
      reasons.push(`harm-certified: ${ebh.harm.certified.join(', ')}`);
    } else if (verdict === VERDICTS.PASS) {
      reasons.push(`all-improvements-certified: ${K} of ${K} claims`);
    } else {
      if (taint.kept === 0) reasons.push('no-untainted-scores: every score was tainted or missing');
      else reasons.push(`evidence-ran-out: ${cert.improve.kStar} of ${K} improvements certified, no harm certified`);
    }
    unusedNotes.sort(byId);
    for (const n of unusedNotes) reasons.push(n.text);
    claims.sort(byId);
  }

  const certificate = {
    schema: CERTIFICATE_SCHEMA,
    patchId: inp.patchId,
    inputsSha256: sha256Hex(canonicalInputOf(inp)),
    verdict,
    accept: verdict === VERDICTS.PASS,
    reasons,
    alpha,
    method: {
      bet: method.bet,
      c: method.bet === 'agrapa' ? method.c : undefined,
      fraction: method.bet === 'fixed' ? method.fraction : undefined,
      stop: method.stop,
      freeze: 'each e-process freezes at K/alpha',
      tests: 'per claim: improve H0 mean D <= 0, harm H0 mean D >= 0; e-BH per family',
    },
    base: { testsRun: inp.base.testsRun, testsFailed: inp.base.testsFailed, green },
    mutants: { planted: inp.mutants.length, caught: inp.mutants.length - missed.length, missed, trusted },
    taint,
    evaluated,
    stoppedAt,
    claims,
    ebh,
    guarantees: GATE_GUARANTEES.slice(),
  };
  const json = canonicalJSON(certificate);
  return { verdict, accept: verdict === VERDICTS.PASS, certificate: JSON.parse(json), json, sha256: sha256Hex(json) };
}
