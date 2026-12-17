// ppi.mjs: prediction-powered estimation of a mean score, when gold labels are expensive and cheap
// predictors (for example small judge models) can score many more tasks.
//
// Inputs: n gold-labelled tasks with gold score y_i and predictor outputs f(X_i); N more tasks with predictor
// outputs only, f(X~_j). One predictor gives a number per task; p predictors give a row of p numbers.
//
// Estimator (PPI++, Angelopoulos, Duchi and Zrnic, arXiv:2311.01453, Example 6.1, mean case; with a vector
// lambda for several predictors):
//   theta_hat = mean_n(y) + lambda^T ( mean_N(f~) - mean_n(f) )
//   lambda = 0 is the classical mean of the gold labels; lambda = 1 (one predictor) is plain PPI
//   (Angelopoulos, Bates, Fannjiang, Jordan and Zrnic, Science 382(6671):669-674, 2023, arXiv:2301.09633).
// Power tuning ('tuned'):
//   one predictor (stated in PPI++):  lambda = Cov_n(y, f) / ((1 + n/N) * Var_{N+n}(f))
//   p predictors (derived independently here, not transcribed from a paper): minimising the CLT variance
//   below over lambda gives lambda = Sigma^{-1} c / (1 + n/N), with Sigma = Cov_{N+n}(f) (pooled over all
//   n + N rows) and c = Cov_n(f, y). With p = 1 it reduces to the PPI++ formula above. A small ridge term,
//   relative to the predictors' own variance, keeps the solve defined when predictors are constant or
//   collinear.
//   Prior work: the same vector-lambda form appears earlier, as "PPI++ vector" (Miao et al. 2024), as cited
//   by MultiPPI (arXiv:2603.27414). We have not checked that paper ourselves.
// We call this "multi-predictor PPI++". It is not MultiPPI (Cowen-Breen et al., arXiv:2603.27414), which
// also chooses which predictors to query under a budget; that method is not implemented here.
//
// Interval (CLT, asymptotic only; no finite-sample guarantee):
//   se^2 = Var_n(y - lambda^T f) / n + lambda^T Cov_N(f~) lambda / N,  theta_hat +- z_{1-alpha/2} * se.
//   With lambda = 1 and one predictor this is Algorithm 1 of the PPI paper. All variances use 1/n, 1/N
//   (the PPI paper's Algorithm 1 convention). The gold tasks must be a random sample of the same tasks.
//
// Stable API:
//   normalQuantile(p) -> z with P(Z <= z) = p   (Acklam's rational approximation, |relative error| < 1.2e-9)
//   classicalMean(y, {alpha}) -> {method:'classical', estimate, se, lower, upper, n, alpha}
//   ppiMean({y, fLabeled, fUnlabeled, alpha=0.05, lambda='tuned', ridge=1e-9}) ->
//     {method, estimate, se, lower, upper, lambda, n, N, p, alpha}
//   ppiTunedLambda({y, fLabeled, fUnlabeled, ridge}) -> number (p = 1) or array (p > 1)

const A = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
const B = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
const C = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
const D = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];

export function normalQuantile(p) {
  if (typeof p !== 'number' || !(p > 0 && p < 1)) throw new RangeError('normalQuantile: p must be in (0, 1)');
  const pLow = 0.02425;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5]) / ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1);
  }
  if (p > 1 - pLow) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((A[0] * r + A[1]) * r + A[2]) * r + A[3]) * r + A[4]) * r + A[5]) * q) / (((((B[0] * r + B[1]) * r + B[2]) * r + B[3]) * r + B[4]) * r + 1);
}

function checkAlphaCI(alpha) {
  if (typeof alpha !== 'number' || !Number.isFinite(alpha) || !(alpha > 0 && alpha < 1)) {
    throw new RangeError('alpha must be a number with 0 < alpha < 1');
  }
  return alpha;
}

function checkVector(v, name, minLen) {
  if (!Array.isArray(v)) throw new TypeError(`${name} must be an array of finite numbers`);
  if (v.length < minLen) throw new RangeError(`${name} needs at least ${minLen} entries (got ${v.length})`);
  for (const x of v) if (typeof x !== 'number' || !Number.isFinite(x)) throw new TypeError(`${name} must hold finite numbers only`);
  return v;
}

// Normalise predictor input to rows of length p. Returns {rows, p}.
function toRows(f, name, minLen) {
  if (!Array.isArray(f)) throw new TypeError(`${name} must be an array`);
  if (f.length < minLen) throw new RangeError(`${name} needs at least ${minLen} entries (got ${f.length})`);
  if (f.length > 0 && Array.isArray(f[0])) {
    const p = f[0].length;
    if (p < 1) throw new RangeError(`${name}: each row needs at least one predictor`);
    for (const row of f) {
      if (!Array.isArray(row) || row.length !== p) throw new TypeError(`${name}: every row must have ${p} predictor values`);
      for (const x of row) if (typeof x !== 'number' || !Number.isFinite(x)) throw new TypeError(`${name} must hold finite numbers only`);
    }
    return { rows: f, p };
  }
  checkVector(f, name, minLen);
  return { rows: f.map((x) => [x]), p: 1 };
}

function mean(v) {
  let s = 0;
  for (const x of v) s += x;
  return s / v.length;
}

function colMeans(rows, p) {
  const m = new Array(p).fill(0);
  for (const r of rows) for (let j = 0; j < p; j++) m[j] += r[j];
  for (let j = 0; j < p; j++) m[j] /= rows.length;
  return m;
}

function covMatrix(rows, p) {
  const m = colMeans(rows, p);
  const S = Array.from({ length: p }, () => new Array(p).fill(0));
  for (const r of rows) {
    for (let a = 0; a < p; a++) {
      const da = r[a] - m[a];
      for (let b = a; b < p; b++) S[a][b] += da * (r[b] - m[b]);
    }
  }
  for (let a = 0; a < p; a++) {
    for (let b = a; b < p; b++) {
      S[a][b] /= rows.length;
      S[b][a] = S[a][b];
    }
  }
  return S;
}

// Solve A x = b by Gaussian elimination with partial pivoting (A small and symmetric positive semidefinite + ridge).
function solve(Ain, bin) {
  const p = bin.length;
  const A = Ain.map((r) => r.slice());
  const b = bin.slice();
  for (let col = 0; col < p; col++) {
    let piv = col;
    for (let r = col + 1; r < p; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    if (A[piv][col] === 0) throw new RangeError('ppi: predictor covariance is singular even after the ridge term');
    if (piv !== col) {
      [A[piv], A[col]] = [A[col], A[piv]];
      [b[piv], b[col]] = [b[col], b[piv]];
    }
    for (let r = col + 1; r < p; r++) {
      const f = A[r][col] / A[col][col];
      if (f === 0) continue;
      for (let k = col; k < p; k++) A[r][k] -= f * A[col][k];
      b[r] -= f * b[col];
    }
  }
  const x = new Array(p).fill(0);
  for (let r = p - 1; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < p; k++) s -= A[r][k] * x[k];
    x[r] = s / A[r][r];
  }
  return x;
}

function tunedLambdaVector(y, lab, unl, p, ridge) {
  const n = y.length;
  const N = unl.length;
  const pooled = lab.concat(unl);
  const S = covMatrix(pooled, p);
  const my = mean(y);
  const mf = colMeans(lab, p);
  const c = new Array(p).fill(0);
  for (let i = 0; i < n; i++) for (let j = 0; j < p; j++) c[j] += (lab[i][j] - mf[j]) * (y[i] - my);
  for (let j = 0; j < p; j++) c[j] /= n;
  let trace = 0;
  for (let j = 0; j < p; j++) trace += S[j][j];
  // purely relative ridge: multiplying every predictor by a constant k divides lambda by k and leaves the
  // estimate unchanged. When every predictor is constant (trace 0), c is 0 too and any positive ridge gives 0.
  const meanVar = trace / p;
  const r = meanVar > 0 ? ridge * meanVar : ridge;
  for (let j = 0; j < p; j++) S[j][j] += r;
  const x = solve(S, c);
  const shrink = 1 + n / N;
  return x.map((v) => v / shrink);
}

function checkRidge(ridge) {
  if (typeof ridge !== 'number' || !Number.isFinite(ridge) || !(ridge > 0)) throw new RangeError('ridge must be a positive finite number');
  return ridge;
}

function prepare({ y, fLabeled, fUnlabeled }) {
  checkVector(y, 'y', 2);
  const lab = toRows(fLabeled, 'fLabeled', 2);
  const unl = toRows(fUnlabeled, 'fUnlabeled', 2);
  if (lab.rows.length !== y.length) throw new RangeError('fLabeled must have one entry per gold label in y');
  if (lab.p !== unl.p) throw new RangeError('fLabeled and fUnlabeled must have the same number of predictors');
  return { y, lab: lab.rows, unl: unl.rows, p: lab.p };
}

export function ppiTunedLambda(args) {
  if (args === null || typeof args !== 'object') throw new TypeError('ppiTunedLambda: expected {y, fLabeled, fUnlabeled}');
  const ridge = checkRidge(args.ridge === undefined ? 1e-9 : args.ridge);
  const { y, lab, unl, p } = prepare(args);
  const lam = tunedLambdaVector(y, lab, unl, p, ridge);
  return p === 1 ? lam[0] : lam;
}

export function classicalMean(y, opts = {}) {
  checkVector(y, 'y', 2);
  const alpha = checkAlphaCI(opts.alpha === undefined ? 0.05 : opts.alpha);
  const n = y.length;
  const m = mean(y);
  let v = 0;
  for (const x of y) v += (x - m) * (x - m);
  v /= n;
  const se = Math.sqrt(v / n);
  const z = normalQuantile(1 - alpha / 2);
  return { method: 'classical', estimate: m, se, lower: m - z * se, upper: m + z * se, n, alpha };
}

export function ppiMean(args) {
  if (args === null || typeof args !== 'object') throw new TypeError('ppiMean: expected {y, fLabeled, fUnlabeled, alpha, lambda}');
  const alpha = checkAlphaCI(args.alpha === undefined ? 0.05 : args.alpha);
  const ridge = checkRidge(args.ridge === undefined ? 1e-9 : args.ridge);
  const { y, lab, unl, p } = prepare(args);
  const n = y.length;
  const N = unl.length;
  const spec = args.lambda === undefined ? 'tuned' : args.lambda;
  let lam;
  let method;
  if (spec === 'tuned') {
    lam = tunedLambdaVector(y, lab, unl, p, ridge);
    method = p === 1 ? 'ppi++' : 'multi-predictor ppi++';
  } else if (typeof spec === 'number' && p === 1) {
    if (!Number.isFinite(spec)) throw new RangeError('lambda must be finite');
    lam = [spec];
    method = spec === 1 ? 'ppi' : 'ppi (fixed lambda)';
  } else if (Array.isArray(spec) && spec.length === p && spec.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    lam = spec.slice();
    method = p === 1 && spec[0] === 1 ? 'ppi' : 'ppi (fixed lambda)';
  } else {
    throw new TypeError(`lambda must be 'tuned', a number (one predictor) or an array of ${p} numbers`);
  }
  const my = mean(y);
  const mfn = colMeans(lab, p);
  const mfN = colMeans(unl, p);
  let estimate = my;
  for (let j = 0; j < p; j++) estimate += lam[j] * (mfN[j] - mfn[j]);
  // Var_n(y - lambda^T f)
  const resid = new Array(n);
  for (let i = 0; i < n; i++) {
    let s = y[i];
    for (let j = 0; j < p; j++) s -= lam[j] * lab[i][j];
    resid[i] = s;
  }
  const mr = mean(resid);
  let vr = 0;
  for (const r of resid) vr += (r - mr) * (r - mr);
  vr /= n;
  // lambda^T Cov_N(f~) lambda
  const SN = covMatrix(unl, p);
  let vf = 0;
  for (let a = 0; a < p; a++) for (let b = 0; b < p; b++) vf += lam[a] * SN[a][b] * lam[b];
  if (vf < 0) vf = 0;
  const se = Math.sqrt(vr / n + vf / N);
  const z = normalQuantile(1 - alpha / 2);
  return {
    method,
    estimate,
    se,
    lower: estimate - z * se,
    upper: estimate + z * se,
    lambda: p === 1 ? lam[0] : lam,
    n,
    N,
    p,
    alpha,
  };
}
