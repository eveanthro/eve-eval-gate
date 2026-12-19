# eve-eval-gate

[![CI](https://github.com/eveanthro/eve-eval-gate/actions/workflows/ci.yml/badge.svg)](https://github.com/eveanthro/eve-eval-gate/actions/workflows/ci.yml)

> **Standalone clean-room utility, tested on synthetic data only.** Zero dependencies, Node built-ins only, no network. It holds none of EVE's code: EVE's core stays closed and proprietary.

A standalone eval gate, designed for an independent, local AI (EVE) to run on the patches it proposes to its own code, before any patch is accepted.
It is not yet wired into EVE's live system. Today this folder is a demonstration on synthetic data only.
It was written by an AI coding assistant for EVE's solo creator, Carlos Fabian Conci.
Its first checks draw on lessons from EVE's own self-improvement runs, for example a test gate that was found red on unchanged code.

This folder stands alone: zero dependencies, Node built-ins only, no network, synthetic data only.

## 3-line quickstart: Red-Team the gate in under 10 seconds

Node.js 24 or newer; zero dependencies, nothing to install, no network.

```sh
git clone https://github.com/eveanthro/eve-eval-gate.git && cd eve-eval-gate
npm run redteam         # proves all 4 adversarial failure modes fail closed (< 3 s)
npm test                # full unit, red-team, package hygiene, and Monte Carlo suite
```

## CLI (zero-dependency)

Run directly with Node 24+ and nothing to install (or via `npx eve-eval-gate ...` when installed):

```sh
./bin/eve-eval-gate.mjs redteam
./bin/eve-eval-gate.mjs run --timeout 5000 --grace 500 -- node -e "console.log('ok')"
./bin/eve-eval-gate.mjs worktree-check --declared README.md
./bin/eve-eval-gate.mjs worktree-check --declared file1.mjs,file2.mjs --revert
```

`run` and `worktree-check` emit deterministic single-line canonical JSON (sorted keys, no `pid`/`pgid`/`durationMs` or host paths) with fail-closed exit codes: `0` = verified pass, `1` = gate failure (non-zero exit, signal, timeout, or undeclared tracked mutation even after `--revert`), `2` = usage/manifest error, `3` = `no_answer` (spawn failure or non-Git directory).

Drop the execution and statistical guards into any open-source coding agent loop:

```js
import { guardWorktreeRun, runInSandbox, enforceRequiredGates, evaluatePatch } from 'eve-eval-gate';

const guarded = await guardWorktreeRun(
  () => runInSandbox('npm', ['test'], {
    cwd: repoDir,
    sandbox: { binary: sandboxBin, args: sandboxArgs },
    timeoutMs: 30_000,
    graceMs: 5_000,
  }),
  { cwd: repoDir, declaredFiles: patch.files, revert: true },
);
const checklist = enforceRequiredGates({
  requiredGates: ['sandbox-tests'],
  gateResults: { 'sandbox-tests': guarded },
  baseline: { testsRun: 120, testsFailed: 0 },
});
if (!checklist.accept) throw new Error(`Gate refused patch: ${checklist.reasons.join('; ')}`);
const verdict = evaluatePatch(patchEvalInput); // green base + mutants + anytime e-BH certificate
```

See [docs/failure-modes.md](docs/failure-modes.md) for the full engineering log covering process-group escalation, silent sandbox degradation, undeclared worktree mutations, and skipped-gate / red-baseline laundering.

## Run the synthetic demo in 10 seconds

Node.js 24 or newer; nothing to install, no network, synthetic data only.

```sh
git clone https://github.com/eveanthro/eve-eval-gate.git
cd eve-eval-gate
npm run demo            # five synthetic patches, one per verdict
npm run null-run:check  # recompute the seeded Monte Carlo, compare byte for byte
npm test                # the full suite
```

Verified when this copy was exported (`null-run:check` took 6.2 s; the recomputed results matched `results/null-run.json` byte for byte):

- a single e-process on a fair coin (no real effect) rejected 2.90% of runs, inside its 6.46% bound at alpha 0.05;
- with a real effect of 0.10 it rejected 97.30%;
- ten dependent patches (mixed, rho 0.5): false "improves" 0.09%, against an e-BH bound of 3.00%;
- one harmful patch among four was failed in 99.60% of runs.

## Run it (under 30 seconds)

Requirements: Node.js 24 or newer. Nothing to install.

```sh
npm test               # same as: node --test (includes the Red-Team suite)
npm run redteam        # adversarial Red-Team suite alone (< 3 s)
npm run demo           # five synthetic patches, one per verdict, plus a prediction-powered estimate
npm run null-run:check # recompute the seeded Monte Carlo and compare it byte for byte with results/null-run.json
npm run null-run       # regenerate results/null-run.json
```

Measured on the laptop it was built on, with Node 24.16 at the lowest CPU priority while other work was running:

- the whole suite (`node --test`): 70 tests in about 5 to 7 s of wall time (the test runner ran the 8 files in parallel on 6 cores). Most of it is one test that recomputes the whole seeded Monte Carlo and compares it with `results/null-run.json` byte for byte;
- `npm run null-run`: about 5 to 6 s.

It was run only on Node 24.16. It was not run on Node 20 or 22, so `package.json` asks for Node 24 or newer.

## What the gate checks, in order

An earlier check decides before a later one is looked at.

1. **Green base first.** The untouched code must pass its own tests before the patch is judged.
   If it fails them, or ran none, the verdict is `REFUSE-RED-BASE`, not `FAIL`.
   A red base says little about the patch.
2. **Planted mutants.** Every run plants known breakages, and the run must catch all of them (at least one must be planted).
   If it misses one, the run itself is not trusted: `UNTRUSTED-GATE`.
3. **Taint exclusion.** Scores flagged `tainted: true` are left out of every count and every test.
   Flags must come from causes that do not depend on the score, such as a known-bad run window.
   A tainted score keeps its position: that claim skips that step, so the claims stay aligned task by task.
4. **Sequential certification.** For each claim the gate takes one paired score difference per task, D = score(patched) − score(base), with D in [−1, 1].
   It runs two one-sided e-processes on these differences: *improve* (H0: mean D ≤ 0) and *harm* (H0: mean D ≥ 0).
   - All claims advance in lockstep, in the order the tasks were scored: position t of every claim's score list is step t.
   - After each task, e-BH is applied to the improve family and, separately, to the harm family.
   - With the default stop rule (`decided`), the run stops when every claim is decided or the data ends. With `stop: 'end'` it always reads every score.
   - Scores after the stop are not used by the verdict. If the unused scores of a certified claim point the other way, the certificate adds a `warning-unused-scores` reason; the verdict does not change.
   - The verdict rule is one function, `verdictFrom`, used by the gate and by the Monte Carlo below: `FAIL` if any harm is certified, else `PASS` if every claim's improvement is certified, else `INCONCLUSIVE`.

| verdict | meaning | accept the patch? |
|---|---|---|
| `PASS` | every claim's improvement is certified, and no harm is | yes |
| `FAIL` | a harm is certified on at least one claim | no |
| `INCONCLUSIVE` | the evidence ran out (no effect shown either way, or every score was tainted) | no, gather more tasks |
| `REFUSE-RED-BASE` | the base fails its own tests, or ran none, so the patch was not judged | no, repair the base first |
| `UNTRUSTED-GATE` | the run missed a planted breakage, or had none, so the patch was not judged | no, repair the run first |

The gate returns a certificate as canonical JSON with its sha256.
The JSON has keys sorted at every level and no whitespace, and numbers are rounded to 12 significant digits.
It holds no timestamps, so the same input always gives the same hash.
It also holds `inputsSha256`, the sha256 of `canonicalInputJSON(input)`: the normalized input at full precision, with claims and mutants sorted by id and every score in its scored order.
Whoever holds the inputs can recompute it.

**The sha256 detects accidental change only. It is not a signature or a proof.**
Anyone can write a certificate and its hash by hand.

- `verifyCertificate(json, sha256)` checks that a certificate is intact, canonical, of this schema and self-consistent (for example `accept` is true exactly when the verdict is `PASS`). A hand-written certificate that is consistent still passes this check.
- To check a verdict, keep the inputs and re-run the gate: `recheckCertificate(json, input)` re-runs `evaluatePatch` with the method recorded in the certificate and compares the result byte for byte.
  So that the recorded method is exact, `evaluatePatch` refuses a `c` or `fraction` with more than 12 significant digits (for example 1/3): use a value such as 0.3 or 0.333.

## The statistics, and exactly what is guaranteed

### The e-process: `lib/eprocess.mjs`

The test is a betting capital process from Waudby-Smith and Ramdas (2024).
In the paper's [0, 1] units, X_t = (D_t + 1)/2, the null mean is m = 1/2, and

    K_t = Π_{i ≤ t} (1 + λ_i (X_i − m)),   K_0 = 1.

Because X_t − m = D_t/2, each factor equals 1 + β_t D_t with β_t = λ_t/2.

- **aGRAPA bet** (the paper's Appendix B.3): λ_t = clip( (μ̂_{t−1} − m) / (σ̂²_{t−1} + (μ̂_{t−1} − m)²), lower, c/m ).
  - The running estimates take the regularized form of the paper's Appendix E.4 example:
    μ̂_t = (1/2 + Σ_{i≤t} X_i)/(t+1) and σ̂²_t = (1/20 + Σ_{i≤t} (X_i − μ̂_i)²)/(t+1).
  - Appendix B.3 does not define μ̂ and σ̂², so using the E.4 form here is our choice.
  - The default truncation is c = 1/2; any 0 < c < 1 may be used.
    Appendix B.3 itself asks only for c ≤ 1. The paper suggests c = 1/2 or 3/4 as defaults for its hedged and plug-in bets, and we use the same default here.
- **One-sided restriction:** the paper's two-sided truncation uses lower = −c/(1−m); this test uses lower = 0.
  A non-negative bet keeps K_t a supermartingale for every mean ≤ m, which is what a composite null needs.
  This restriction is our derivation from the paper's capital process; the paper does not state it as a result.
- **Fixed-fraction bet:** β_t = β for every task, with 0 ≤ β < 1.
- **Guarantee (Ville's inequality):** under H0, P(K_t ≥ 1/α for some t) ≤ α.
  - You may look after every task and stop whenever you like.
  - The value of the process at any stopping time is an e-value.
  - A process that is frozen once it reaches a level (here K/α) is still a non-negative supermartingale.

### e-BH: `lib/ebh.mjs`

The procedure is from Wang and Ramdas (2022). With K e-values and e_[k] the k-th largest:

- k* = max{ k : k · e_[k] / K ≥ 1/α }, and the k* claims with the largest e-values are rejected (certified);
- equivalently, a claim is certified iff e ≥ K/(α k*);
- the paper's Theorem 2: FDR ≤ α K0/K, for arbitrarily dependent e-values.

**Sequential use.** The e-processes advance, and e-BH is re-applied after every task.

- *Covered:* the set reported at the stopping time. Each process value at a stopping time is an e-value, so Theorem 2 applies to that set.
- *Not covered:* the union of the sets rejected at earlier looks. Report only the set at the stop.
- A process that reaches K/α is frozen. It then clears every e-BH threshold, so that claim stays certified at every later look.

**What this means for the gate's verdicts:**

- P(`PASS`) ≤ α whenever at least one claim does not truly improve.
  For e-BH to certify all K claims, every improve e-value must be at least 1/α at the stop.
  For any one fixed true null, that happens with probability at most α.
- P(`FAIL`) ≤ α whenever no claim is truly harmed.
  When every harm null is true, the FDR equals the chance of any rejection, and e-BH bounds it by α.
- Within each family, the expected share of false certifications is ≤ α K0/K. Pooled over both families, the bound is only 2α.
- These guarantees assume:
  - D lies in [−1, 1];
  - the claims, the options (`bet`, `c`, `fraction`, `stop`) and the task order are fixed before any score is seen, for example with the tasks shuffled by a pre-committed seed. When all scores already exist in a batch, choosing their order after looking at them can choose the verdict;
  - the null holds for each task given the past (E[D_t | past] ≤ 0 for improve, ≥ 0 for harm);
  - taint flags are set without looking at the scores.
- Scores after the stop are not looked at by the rule. With the default stop, a patch that helps the early tasks and hurts the later ones can pass; the `warning-unused-scores` reason and the per-claim `keptMeanD` (mean over all untainted scores, next to `meanD` over the scores used) make that visible.
- With `stop: 'end'`, one claim can be certified in both families. The gate then reports it as harm, and the verdict is `FAIL`.

### Prediction-powered estimates: `lib/ppi.mjs`

The gold score of a task (a careful human or a strong judge) is expensive; cheap judges can score many more tasks.

- **Estimator:** θ̂ = mean_n(y) + λᵀ (mean_N(f̃) − mean_n(f)), the mean case of PPI++ (Angelopoulos, Duchi and Zrnic).
  - λ = 0 gives the classical mean of the gold scores.
  - λ = 1 with one predictor gives plain PPI (Angelopoulos, Bates, Fannjiang, Jordan and Zrnic, 2023).
- **Power tuning with one predictor**, as stated in PPI++: λ = Cov_n(y, f) / ((1 + n/N) Var_{N+n}(f)).
- **Several predictors ("multi-predictor PPI++"):** minimising the same CLT variance gives λ = Σ⁻¹ c / (1 + n/N).
  - Σ = Cov(f) is pooled over all n + N tasks, and c = Cov_n(f, y).
  - We derived this formula independently; it reduces to the one-predictor formula when there is one predictor.
  - The same vector-λ form appears in earlier work: MultiPPI (below) cites it as "PPI++ vector" (Miao et al. 2024). We have not checked that paper ourselves.
  - A small ridge term, relative to the predictors' own variance, keeps the solve defined for constant or duplicated predictors. Multiplying every predictor by a constant leaves the estimate and the interval unchanged.
- This is not MultiPPI (Cowen-Breen et al., arXiv:2603.27414). MultiPPI also chooses which predictors to query under a budget, and it is not implemented here.
- **Interval:** θ̂ ± z_{1−α/2} · sqrt( Var_n(y − λᵀf)/n + λᵀ Cov_N(f̃) λ / N ).
  - All variances use 1/n and 1/N, as in Algorithm 1 of the PPI paper.
  - The interval relies on the central limit theorem.
- The gate does not use PPI for its verdicts. It is here to estimate a mean score from few gold labels.

## Seeded results (`results/null-run.json`)

Every number below comes from the committed file. All data are synthetic.

- Regenerate the file with `npm run null-run`. The tests recompute the whole file and compare it byte for byte, so every number in the two tables below is checked by `npm test`. They also replay the first stored seeds of each scenario.
- The test uses α = 0.05. The allowed false-positive rate is α + 3 SE = 6.46%, where SE = sqrt(α(1−α)/runs).
- Score distributions: "coin" is D = ±1 with equal chance. "ties" is +1 or −1 with 15% each and 0 otherwise. "uniform" is D uniform on [−1, 1].

**Single e-process:** 2,000 seeded runs per row, each up to 1,000 tasks, stopped at 1/α. Rows marked *null* report the anytime false-positive rate; the other rows report power.

| bet | data | mean D | certified | median stop |
|---|---|---|---|---|
| aGRAPA c=0.5 | coin (null) | 0 | 2.90% | never |
| aGRAPA c=0.5 | ties (null) | 0 | 3.10% | never |
| aGRAPA c=0.5 | uniform (null) | 0 | 3.20% | never |
| aGRAPA c=0.5 | below zero (null) | −0.1 | 0.00% | never |
| aGRAPA c=0.5 | small effect | 0.05 | 35.45% | not within 1,000 |
| aGRAPA c=0.5 | effect | 0.10 | 97.30% | 296 |
| aGRAPA c=0.5 | effect | 0.20 | 100.00% | 61 |
| fixed β=0.2 | coin (null) | 0 | 4.15% | never |
| fixed β=0.2 | ties (null) | 0 | 4.50% | never |
| fixed β=0.2 | uniform (null) | 0 | 5.00% | never |
| fixed β=0.2 | below zero (null) | −0.1 | 0.00% | never |
| fixed β=0.2 | small effect | 0.05 | 55.00% | 836 |
| fixed β=0.2 | effect | 0.10 | 99.70% | 209 |
| fixed β=0.2 | effect | 0.20 | 100.00% | 88 |

In these runs the fixed fraction 0.2 certified more often and sooner at effects 0.05 and 0.10, and aGRAPA was sooner at 0.20.
Under the null the fixed fraction came closer to α (5.00% on uniform data).
A fixed fraction must be chosen before the data are seen; aGRAPA needs no such choice.

**Gate rule over families of claims:** 500 seeded runs per row, each up to 400 tasks. ρ is the chance that a claim's score on a task reuses that task's common draw, which creates positive dependence between claims.
The `PASS` and `FAIL` columns use the gate's own verdict rule (`verdictFrom`), not a copy of it.

| family | K | ρ | FDR improve (bound α·K0/K) | FDR harm (bound) | mean share of improving claims certified | PASS | FAIL |
|---|---|---|---|---|---|---|---|
| 6 not improving (1 of them harmful, mean −0.1) + 4 improving | 10 | 0 | 0.40% (3.00%) | 0.80% (4.50%) | 71.35% | 0.00% | 56.80% |
| same, dependent | 10 | 0.5 | 0.09% (3.00%) | 0.70% (4.50%) | 71.90% | 0.00% | 53.80% |
| 4 null + 4 improving, nothing harmful | 8 | 0.5 | 0.20% (2.50%) | 2.60% (5.00%) | 74.55% | 0.00% | 2.60% |
| 4 improving (0.10, 0.10, 0.20, 0.20) | 4 | 0 | 0.00% (0.00%) | 0.00% (5.00%) | 78.25% | 36.00% | 0.00% |
| 3 improving (0.20) + 1 harmful (−0.20) | 4 | 0 | 0.00% (1.25%) | 0.00% (3.75%) | 99.93% | 0.00% | 99.60% |

How to read the families table:

- In the first two rows, `FAIL` is the right answer, because one claim there is truly harmful.
- The third row has a wrong `FAIL` rate of 2.60%, under α = 5%.
- The fourth row shows the price of requiring every claim. Two claims with mean 0.10 often need more than 400 tasks, so `PASS` came in 36% of runs.

## Stable API

Import from `index.mjs`, or import a single module by relative path (for example `./lib/gate.mjs`).
These names will not change. New names may be added.

`lib/eprocess.mjs`

- `createEProcess({ alpha=0.05, bet='agrapa'|'fixed', c=0.5, fraction, direction='improve'|'harm', freezeAt=1/alpha })` returns a streaming process.
  - `update(d)` returns the current value.
  - `nextFraction()` returns the predictable β for the next task.
  - Properties: `value`, `t`, `stoppedAt`, `frozen`, `frozenAt`, `maxValue`, `snapshot()`.
- `runEProcess(scores, { …same options, stopAtThreshold=true })` returns `{ alpha, threshold, bet, c, fraction, direction, n, path, fractions, stoppedAt, rejected, eValue }`.
- `checkAlpha(alpha)`, `checkScore(d)`, and the constants `DEFAULT_ALPHA`, `DEFAULT_C`, `BETS`, `DIRECTIONS`.

`lib/ebh.mjs`

- `eBH(eValues, alpha=0.05)` returns `{ K, alpha, kStar, threshold, rejected }`. `rejected` holds the certified indices, sorted.
- `runSequentialEBH(streams, { alpha, bet, c, fraction, direction, stop='end'|'first'|'all' })` returns `{ K, alpha, stop, stoppedAt, eValues, kStar, threshold, rejected, rejectedCountByStep }`.
- The constants `SEQUENTIAL_GUARANTEE` and `STOP_RULES`.
  `STOP_RULES` lists the stop rules of `runSequentialEBH` (`end`, `first`, `all`). The gate's own rules are `decided` and `end`.

`lib/ppi.mjs`

- `ppiMean({ y, fLabeled, fUnlabeled, alpha=0.05, lambda='tuned'|number|number[], ridge=1e-9 })` returns `{ method, estimate, se, lower, upper, lambda, n, N, p, alpha }`.
  - `fLabeled` and `fUnlabeled` are arrays of numbers for one predictor, or arrays of rows for several.
- `classicalMean(y, { alpha })` returns `{ method: 'classical', estimate, se, lower, upper, n, alpha }`.
- `ppiTunedLambda({ y, fLabeled, fUnlabeled, ridge })` returns a number for one predictor and an array for several.
- `normalQuantile(p)` returns the standard normal quantile.

`lib/gate.mjs`

- `evaluatePatch(input, { bet='agrapa', c=0.5, fraction, stop='decided'|'end' })` returns `{ verdict, accept, certificate, json, sha256 }`.
  - Each evaluated claim in the certificate reports `kept`, `excluded`, `used`, `meanD` (over the scores used), `keptMeanD` (over all untainted scores), `eImprove`, `eHarm` and `certified`.
- `certifyClaims(sequences, { alpha, bet, c, fraction, stop })` returns `{ K, alpha, stop, stoppedAt, improve, harm, claims }`.
- `verdictFrom(certifyClaimsResult)` returns `FAIL`, `PASS` or `INCONCLUSIVE`: the gate's one verdict rule.
- `canonicalJSON(value)`, `canonicalInputJSON(input)` and `sha256Hex(string)`.
- `verifyCertificate(json, sha256)` returns true when a certificate is intact and self-consistent. It is not proof of the verdict.
- `recheckCertificate(json, input)` returns true when re-running the gate on `input`, with the certificate's recorded method, gives exactly this certificate.
- The constants `VERDICTS`, `CERTIFICATE_SCHEMA` (now `eve-eval-gate/certificate/v2`) and `GATE_GUARANTEES`.

`lib/rng.mjs`

- `createRng(seed)`, `rngFromState(state)`, `deriveSeed(...parts)` and `hashString(str)`.
- The generator is xoshiro128\*\*, seeded through splitmix32. It is not for cryptography.

`lib/runner.mjs` (exported as `eve-eval-gate/runner`)

- `runProcessGroup(command, args=[], { cwd, env, timeoutMs=30000, graceMs=5000, maxOutputBytes=1048576 })` spawns in a detached POSIX process group, kills the entire tree (`-pgid`) with `SIGTERM` -> `SIGKILL` escalation on timeout, and returns `pass: true` only when `exitCode === 0 && !timedOut && !signal && !spawnError`.
- `enforceRequiredGates({ requiredGates, gateResults, baseline })` fails closed on missing, skipped (even with `pass: true`), `no_answer`, or failed required gates, and refuses red or unmeasured baselines (`refuse_red_base`).
- `isProcessAlive(pid)`, `isProcessGroupAlive(pgid)`, `killProcessGroup(pid, signal)`, and constants `DEFAULT_TIMEOUT_MS`, `DEFAULT_GRACE_MS`, `DEFAULT_MAX_OUTPUT_BYTES`, `RUNNER_STATUS`.

`lib/sandbox.mjs` (exported as `eve-eval-gate/sandbox`)

- `resolveBinary(binary, { env })` verifies the configured sandbox binary exists and is executable.
- `probeSandbox(sandbox, opts)` runs a live initialization probe inside the sandbox via `runProcessGroup`.
- `runInSandbox(command, args=[], { sandbox, ...runOpts })` refuses with `status: 'no_answer'`, `executed: false` whenever the sandbox is missing, unconfigured, or fails initialization — never falling back to unsandboxed host execution.
- Constant `SANDBOX_STATUS`.

`lib/worktree.mjs` (exported as `eve-eval-gate/worktree`)

- `normalizeDeclaredFiles(declaredFiles)` validates and normalizes relative file manifests (rejecting absolute paths and `..` traversal).
- `parsePorcelainZ(stdout)` and `getTrackedChanges({ cwd, timeoutMs, graceMs })` inspect staged and unstaged tracked Git mutations using NUL-delimited porcelain output.
- `checkWorktreeHygiene({ cwd, declaredFiles, revert=false })` detects undeclared tracked mutations, optionally reverts them to `HEAD` without touching `declaredFiles`, re-verifies cleanliness, and always fails closed when undeclared mutations occurred.
- `guardWorktreeRun(fn, { cwd, declaredFiles, revert=true, requireCleanBefore=false })` wraps a gate run in `try/finally` so undeclared mutations are caught and reverted even if the run exits `0`, times out, or throws.

`lib/sim.mjs` is the Monte Carlo used by the script and the tests. It is not part of the stable API.

Input of `evaluatePatch`:

```js
{
  patchId: 'patch-42',
  alpha: 0.05,                                   // optional
  base: { testsRun: 240, testsFailed: 0 },       // the untouched base, its own tests
  mutants: [{ id: 'mutant-off-by-one', caught: true }],
  claims: [
    { id: 'reasoning', scores: [1, 0, -1, { d: 1, tainted: true, task: 't9' }] },
  ],
}
```

Bad input throws: a score outside [−1, 1], an α outside (0, 1), a duplicate claim or mutant id, a task id used twice in one claim, a non-boolean `tainted`, an array with holes (for example `new Array(2)` filled only in part), or a `c` or `fraction` with more than 12 significant digits.
Bad input is never turned into a verdict.

## Honest limits

- **Bounded data and order.** The aGRAPA test is valid only for D in [−1, 1], with tasks scored in a pre-committed order and the null read as a conditional mean given the past.
- **The derived parts.** The one-sided restriction and the choice of μ̂ and σ̂² are derivations, not statements of the paper. So is the vector λ of multi-predictor PPI++ (the same form appears in earlier work, as noted above). No statistician has reviewed this code.
- **PPI intervals are asymptotic.** They come from the central limit theorem, carry no finite-sample guarantee, and need the gold tasks to be a random sample of the same tasks.
- **Simulations stop at a horizon.** They check an anytime claim only up to 1,000 tasks (single) or 400 tasks (families). Ville's inequality covers every horizon, but the simulations do not.
- **Synthetic data.** Every input in the tests, the demo and `results/` is made up and seeded. Nothing here measures any real system.
- **Floating point without a stop.** `runEProcess(..., { stopAtThreshold: false })` on a long stream can overflow to `Infinity` when every score is positive. A long run of losses can underflow to 0, which then stays 0. The gate is not affected, because it freezes each process at K/α and its factors are bounded.
- **What a certificate does not cover.** It is not a signature and proves nothing by itself: its sha256 detects accidental change only, and anyone can write a consistent certificate by hand. To check a verdict, re-run the gate on the stored inputs (`recheckCertificate`). Even then, nothing here proves the inputs are honest: the base result, the mutant results and the taint flags are trusted as given.
- **Not yet in use.** The gate is not wired into EVE's live system, so no live patch has been judged by it.
- **Tested on one Node version.** The suite was run only on Node 24.16 (V8). The e-process uses only +, −, × and ÷, so its results should be bit-identical on other engines, but that was not tested.
- **No continuous monitoring across patches.** Each patch gets its own gate run. Running many patches through the gate and accepting the ones that pass has a per-patch error of at most α, not a total one.

## References

- Waudby-Smith and Ramdas. Estimating means of bounded random variables by betting. *JRSS-B* 86(1):1–27, 2024. doi:10.1093/jrsssb/qkad009. arXiv:2010.09686. (Capital process §4, hedged capital Theorem 3, aGRAPA Appendix B.3, worked example Appendix E.4.)
- Wang and Ramdas. False discovery rate control with e-values. *JRSS-B* 84(3):822–852, 2022. doi:10.1111/rssb.12489. arXiv:2009.02824. (e-BH eq. (1)/(5), Theorem 2.)
- Angelopoulos, Bates, Fannjiang, Jordan and Zrnic. Prediction-powered inference (PPI). *Science* 382(6671):669–674, 2023. doi:10.1126/science.adi6000. arXiv:2301.09633. (Algorithm 1.)
- Angelopoulos, Duchi and Zrnic. PPI++. arXiv:2311.01453. (Example 6.1, mean case, and the optimal λ.)
- Related work, not implemented here:
  - Charlie Cowen-Breen, Alekh Agarwal, Stephen Bates, William W. Cohen, Jacob Eisenstein, Amir Globerson and Adam Fisch. Multiple-Prediction-Powered Inference (MultiPPI). arXiv:2603.27414.
  - Miao et al. 2024, cited by MultiPPI as "PPI++ vector", the earlier source of the vector-λ form. We know it only through that citation.
  - Daniel Csillag, Claudio José Struchiner and Guilherme Tegoni Goedert. Prediction-Powered E-Values. arXiv:2502.04294.

## License

MIT. See `LICENSE`. Copyright (c) 2026 Carlos Fabian Conci.
