// eprocess.mjs: an anytime-valid one-sided test that a patch improves a bounded paired score.
//
// Data: one paired score difference per task, D_t = score(patched) - score(base), with D_t in [-1, 1].
// Null hypothesis for direction 'improve': H0: E[D_t | past] <= 0 for every t (the patch does not help).
// Direction 'harm' runs the same test on -D_t (H0: E[D_t | past] >= 0, the patch does not hurt).
//
// Method: a betting capital process (Waudby-Smith and Ramdas, "Estimating means of bounded random
// variables by betting", JRSS-B 86(1):1-27, 2024, arXiv:2010.09686). In the paper's [0, 1] units,
//   X_t = (D_t + 1) / 2,  m = 1/2,  K_t = prod_{i<=t} (1 + lambda_i * (X_i - m)),  K_0 = 1.
// Since X_t - m = D_t / 2, each factor is 1 + beta_t * D_t with beta_t = lambda_t / 2 (the "fraction" below).
//
// Bets (lambda_t uses only X_1..X_{t-1}, so it is predictable):
//   'agrapa' (Appendix B.3 of the paper):
//       lambda_t = clip( (mu_{t-1} - m) / (s2_{t-1} + (mu_{t-1} - m)^2),  lower, c/m )
//     with the regularized running estimates of the paper's Appendix E.4 worked example:
//       mu_t = (1/2 + sum_{i<=t} X_i) / (t + 1),   s2_t = (1/20 + sum_{i<=t} (X_i - mu_i)^2) / (t + 1).
//     The paper's two-sided truncation has lower = -c/(1-m). This one-sided test uses lower = 0, because a
//     non-negative bet is what keeps K_t a supermartingale for EVERY mean <= m (a composite null). That
//     restriction is our derivation from the paper's capital process, not a result the paper states.
//     Appendix B.3 does not define mu and s2; the E.4 form is our choice, so that t = 1 is defined.
//   'fixed': beta_t = fraction for every t (a plain fixed-fraction bet), 0 <= fraction < 1.
//   c must satisfy 0 < c < 1 (the paper allows c <= 1; c < 1 keeps capital strictly positive).
//
// Validity: under H0 each factor has conditional mean <= 1 and is >= 1 - c > 0, so K_t is a non-negative
// supermartingale. Ville's inequality gives P(exists t: K_t >= 1/alpha) <= alpha. So you may look after
// every task and stop whenever you like; stopping at the first t with K_t >= 1/alpha is a level-alpha test.
// The value of the process at any stopping time (including a frozen value, see freezeAt) is an e-value.
//
// Only +, -, *, / are used on data. JavaScript requires IEEE 754 double arithmetic with round-to-nearest for
// these, so results should be bit-identical on every engine; this was checked only on Node 24 (V8).
//
// Stable API:
//   DEFAULT_ALPHA, DEFAULT_C, BETS, DIRECTIONS
//   checkAlpha(alpha) -> alpha             throws RangeError unless 0 < alpha < 1
//   checkScore(d) -> d                     throws RangeError unless d is a finite number in [-1, 1]
//   createEProcess({alpha, bet, c, fraction, direction, freezeAt}) -> process
//     process.update(d) -> current value  process.nextFraction() -> beta for the next task (predictable)
//     process.value, process.t, process.stoppedAt (first t with value >= 1/alpha, or null),
//     process.frozen, process.frozenAt, process.maxValue, process.snapshot()
//   runEProcess(scores, {alpha, bet, c, fraction, direction, stopAtThreshold=true}) ->
//     {alpha, threshold, bet, c, fraction, direction, n, path, fractions, stoppedAt, rejected, eValue}

export const DEFAULT_ALPHA = 0.05;
export const DEFAULT_C = 0.5;
export const BETS = Object.freeze(['agrapa', 'fixed']);
export const DIRECTIONS = Object.freeze(['improve', 'harm']);

const M = 0.5; // the null mean in [0, 1] units
const MU_PRIOR = 0.5; // E.4: mu_t = (1/2 + sum X) / (t + 1)
const S2_PRIOR = 0.05; // E.4: s2_t = (1/20 + sum (X - mu)^2) / (t + 1)

export function checkAlpha(alpha) {
  if (typeof alpha !== 'number' || !Number.isFinite(alpha) || !(alpha > 0 && alpha < 1)) {
    throw new RangeError(`alpha must be a number with 0 < alpha < 1 (got ${String(alpha)})`);
  }
  return alpha;
}

export function checkScore(d) {
  if (typeof d !== 'number' || !Number.isFinite(d) || d < -1 || d > 1) {
    throw new RangeError(`each score difference D must be a finite number in [-1, 1] (got ${String(d)})`);
  }
  return d;
}

function checkOptions(opts) {
  if (opts === null || typeof opts !== 'object') throw new TypeError('options must be an object');
  const alpha = checkAlpha(opts.alpha === undefined ? DEFAULT_ALPHA : opts.alpha);
  const bet = opts.bet === undefined ? 'agrapa' : opts.bet;
  if (!BETS.includes(bet)) throw new RangeError(`bet must be one of ${BETS.join(', ')} (got ${String(bet)})`);
  const direction = opts.direction === undefined ? 'improve' : opts.direction;
  if (!DIRECTIONS.includes(direction)) throw new RangeError(`direction must be one of ${DIRECTIONS.join(', ')}`);
  let c = null;
  let fraction = null;
  if (bet === 'agrapa') {
    c = opts.c === undefined ? DEFAULT_C : opts.c;
    if (typeof c !== 'number' || !Number.isFinite(c) || !(c > 0 && c < 1)) throw new RangeError('c must satisfy 0 < c < 1');
  } else {
    fraction = opts.fraction;
    if (typeof fraction !== 'number' || !Number.isFinite(fraction) || !(fraction >= 0 && fraction < 1)) {
      throw new RangeError("bet 'fixed' needs a fraction with 0 <= fraction < 1");
    }
  }
  const threshold = 1 / alpha;
  const freezeAt = opts.freezeAt === undefined ? threshold : opts.freezeAt;
  if (typeof freezeAt !== 'number' || Number.isNaN(freezeAt) || freezeAt < threshold) {
    throw new RangeError('freezeAt must be a number >= 1/alpha (Infinity means never freeze)');
  }
  return { alpha, bet, c, fraction, direction, threshold, freezeAt };
}

export function createEProcess(opts = {}) {
  const o = checkOptions(opts);
  const sign = o.direction === 'harm' ? -1 : 1;
  let t = 0; // scores offered so far
  let n = 0; // scores that moved the estimates (all offered scores before freezing)
  let sumX = 0;
  let sumSq = 0;
  let value = 1;
  let maxValue = 1;
  let stoppedAt = null;
  let frozenAt = null;

  function nextFraction() {
    if (frozenAt !== null) return 0;
    if (o.bet === 'fixed') return o.fraction;
    const mu = (MU_PRIOR + sumX) / (n + 1);
    const s2 = (S2_PRIOR + sumSq) / (n + 1);
    const diff = mu - M;
    let lambda = diff / (s2 + diff * diff);
    const upper = o.c / M;
    if (!(lambda > 0)) lambda = 0; // one-sided: never bet against the alternative (also maps NaN to 0)
    if (lambda > upper) lambda = upper;
    return lambda / 2; // beta = lambda / 2 in D units
  }

  function update(d) {
    checkScore(d);
    t += 1;
    if (frozenAt !== null) return value;
    const ds = sign * d;
    const beta = nextFraction();
    value = value * (1 + beta * ds);
    if (value > maxValue) maxValue = value;
    // update the running estimates in [0, 1] units
    const x = (ds + 1) / 2;
    n += 1;
    sumX += x;
    const muI = (MU_PRIOR + sumX) / (n + 1);
    sumSq += (x - muI) * (x - muI);
    if (stoppedAt === null && value >= o.threshold) stoppedAt = t;
    if (value >= o.freezeAt) frozenAt = t;
    return value;
  }

  return {
    update,
    nextFraction,
    get value() { return value; },
    get t() { return t; },
    get stoppedAt() { return stoppedAt; },
    get frozen() { return frozenAt !== null; },
    get frozenAt() { return frozenAt; },
    get maxValue() { return maxValue; },
    get options() { return { ...o }; },
    snapshot() {
      return { t, value, maxValue, stoppedAt, frozenAt, threshold: o.threshold, alpha: o.alpha, direction: o.direction };
    },
  };
}

export function runEProcess(scores, opts = {}) {
  if (!Array.isArray(scores)) throw new TypeError('scores must be an array of numbers in [-1, 1]');
  for (const d of scores) checkScore(d);
  const stopAtThreshold = opts.stopAtThreshold === undefined ? true : opts.stopAtThreshold;
  if (typeof stopAtThreshold !== 'boolean') throw new TypeError('stopAtThreshold must be a boolean');
  const procOpts = { ...opts };
  delete procOpts.stopAtThreshold;
  if (!stopAtThreshold && procOpts.freezeAt === undefined) procOpts.freezeAt = Infinity;
  const p = createEProcess(procOpts);
  const o = p.options;
  const path = [];
  const fractions = [];
  for (const d of scores) {
    fractions.push(p.nextFraction());
    path.push(p.update(d));
    if (stopAtThreshold && p.stoppedAt !== null) break;
  }
  return {
    alpha: o.alpha,
    threshold: o.threshold,
    bet: o.bet,
    c: o.c,
    fraction: o.fraction,
    direction: o.direction,
    n: path.length,
    path,
    fractions,
    stoppedAt: p.stoppedAt,
    rejected: p.stoppedAt !== null,
    eValue: p.value,
  };
}
