# Failure Modes in Self-Modifying Coding Agent Gates

An evaluation gate is only as trustworthy as the execution harness underneath it. Even a statistically sound certification procedure (`lib/gate.mjs`) can be defeated if the harness hangs indefinitely, silently drops isolation, allows unreviewed side effects into the repository, or accepts a patch when a prerequisite check never ran.

This engineering log documents four concrete failure classes observed in autonomous coding-agent evaluation loops and the fail-closed controls implemented in `eve-eval-gate` (`v0.2.0`). Every failure class is reproduced and asserted in under three seconds by `npm run redteam` ([`test/redteam.test.mjs`](../test/redteam.test.mjs)).

---

## 1. Orphaned Process Trees & `SIGTERM`-Trapping Descendants

### Failure Mode
When a gate runner executes a test suite or build tool via a shell or runtime wrapper, the child process routinely spawns grandchildren (test workers, language servers, browsers, or compilers). Naive timeout handlers make two fatal mistakes:

1. **Single-PID signaling:** Calling `child.kill('SIGTERM')` signals only the immediate child. If the child exits or traps `SIGTERM`, grandchildren continue running as orphans, holding file descriptors open, mutating workspace files, or starving later gate runs.
2. **Fail-open exit handling:** A child that traps `SIGTERM` and calls `process.exit(0)` can fool a harness that checks only `exitCode === 0` without checking `timedOut` or `signal`.

### Fail-Closed Control (`lib/runner.mjs`)
- **Detached process groups:** `runProcessGroup` spawns every gate command with `detached: true` on POSIX so the child becomes the leader of its own process group (`pgid === child.pid`).
- **Two-stage PGID escalation:** On timeout (`timeoutMs`), the runner sends `SIGTERM` to `-pgid` (the entire process tree). If any process in the group remains alive after `graceMs` (default `5000` ms, overridable to `~200` ms in tests), it escalates to `SIGKILL` against `-pgid`, destroys lingering stdio pipes, and waits briefly for kernel reaping (`!isProcessGroupAlive(pgid)`).
- **Strict pass predicate:** A run passes **only** when:
  ```js
  exitCode === 0 && !timedOut && !signal && !spawnError
  ```
  A timed-out process that exits `0` during its `SIGTERM` handler still fails closed (`pass: false`, `status: 'fail'`).

### Red-Team Proof
`redteam (a)` spawns a child and grandchild that both install `SIGTERM` traps and hang indefinitely. Under `runProcessGroup(..., { timeoutMs: 900, graceMs: 200 })`, both processes record receipt of `SIGTERM`, escalation sends `SIGKILL` to `-pgid`, both PIDs and the process group are verified dead, and the gate fails closed.

---

## 2. Silent Sandbox Degradation

### Failure Mode
Autonomous patch evaluation relies on OS isolation wrappers (such as container runtimes, namespace tools, or seccomp launchers) to prevent untrusted candidate code from exfiltrating credentials or modifying host state. A common operational anti-pattern is:

```text
if (sandboxAvailable) runSandboxed(cmd) else runDirectlyOnHost(cmd)
```

When the sandbox binary is missing from `PATH`, loses execute permissions, or fails kernel/namespace initialization (for example, unprivileged user namespaces disabled), a fallback silently degrades the gate to unsandboxed host execution while still reporting `pass`.

### Fail-Closed Control (`lib/sandbox.mjs`)
- **Binary resolution & permission check:** `resolveBinary` locates the configured binary (explicit path or `PATH` lookup) and verifies it is a regular executable file.
- **Live initialization probe:** `probeSandbox` executes a minimal no-op probe inside the configured sandbox via `runProcessGroup`. Checking `--version` alone is insufficient because a binary can print its version and still fail namespace or mount setup at runtime.
- **Zero host fallback:** `runInSandbox` refuses immediately with `pass: false`, `status: 'no_answer'`, `sandboxed: false`, `executed: false` whenever the sandbox is unconfigured, missing, non-executable, or fails its probe. The target command is **never spawned**.

### Red-Team Proof
`redteam (b)` passes a target command that creates a sentinel file and exits `0`. Both a missing sandbox path and an executable broken sandbox binary (exiting `125` on init) return `pass: false`, `status: 'no_answer'`, `executed: false`, and the sentinel file is never created. A positive control confirms a healthy sandbox wrapper executes the target normally.

---

## 3. Undeclared Worktree Mutations

### Failure Mode
A candidate patch declares the exact files it intends to modify (for example, `declared.txt`). During evaluation, however, a test fixture, build script, code generator, or adversarial patch can modify *other* tracked files (such as lockfiles, test expectations, CI policies, or gate scripts) and still exit `0`. Worse, a script can stage those changes into the Git index (`git add`) so casual working-tree diffs miss them.

### Fail-Closed Control (`lib/worktree.mjs`)
- **Safe manifest validation:** `normalizeDeclaredFiles` rejects absolute paths, `..` traversal segments, NUL bytes, and sparse array holes.
- **NUL-delimited Git inspection:** `getTrackedChanges` first verifies the directory is a Git worktree (failing closed with `status: 'no_answer'` if not), then parses `git status --porcelain=v1 -z -uno` so both staged and unstaged modifications, deletions, and renames (including paths with spaces) are captured unambiguously.
- **Targeted revert & re-verification:** When `revert: true` (the default in `guardWorktreeRun`), undeclared tracked mutations are reverted back to `HEAD` (handling modifications, staged changes, deletions, newly staged additions, and renames) **without** touching files in `declaredFiles`. The guard then re-runs `git status` to verify zero undeclared mutations remain (`revertVerified: true`).
- **Fail closed even after revert:** Cleaning up side effects restores repo hygiene, but the run itself still returns `pass: false`, `status: 'fail'` with the full `undeclaredModified` list.

### Red-Team Proof
`redteam (c)` initializes an isolated temporary Git repository and runs an exit-`0` command that modifies both `declared.txt` and `undeclared.txt` (followed by a second case that stages a tamper to `undeclared.txt`). `guardWorktreeRun` returns `pass: false`, reports `undeclaredModified: ['undeclared.txt']`, restores `undeclared.txt` to its exact committed content (`revertVerified: true`), and preserves the declared edit in `declared.txt`.

---

## 4. Skipped Gates & Red-Baseline Laundering

### Failure Mode
Two subtle failure modes allow broken or unverified patches to slip through multi-stage evaluation pipelines:

1. **Missing or skipped required gates:** An orchestrator runs a subset of required checks, or a check marks itself `{ status: 'skipped', pass: true }` due to missing fixtures or environment flags, and the aggregator treats the absence of a failure as a pass.
2. **Red-baseline laundering:** The untouched base commit is already failing tests (or ran zero tests). Comparing a candidate patch against a broken or unmeasured baseline produces meaningless diffs, yet a naive gate that looks only at downstream benchmark scores can still emit `PASS`.

### Fail-Closed Control (`lib/runner.mjs` & `lib/gate.mjs`)
- **Mandatory checklist enforcement (`enforceRequiredGates`):** Every gate ID in `requiredGates` must be present in `gateResults`, must not be `skipped` (even if `pass: true` is claimed), must not be `no_answer`, and must satisfy `pass === true && !timedOut && signal == null && exitCode === 0`. If `baseline` is supplied, any `testsRun <= 0`, `testsFailed !== 0`, or `pass === false` fails immediately with `status: 'refuse_red_base'`.
- **Statistical gate preconditions (`evaluatePatch`):** Before evaluating any paired claim scores, `evaluatePatch` enforces green-base-first (`REFUSE-RED-BASE`, `accept: false`) and 100% caught planted mutants (`UNTRUSTED-GATE`, `accept: false`).

### Red-Team Proof
`redteam (d)` verifies that `enforceRequiredGates` rejects missing required gates, skipped gates smuggling `pass: true`, `no_answer` gates, and red/unmeasured baselines, and that `evaluatePatch` refuses red baselines, unmeasured baselines, empty mutant lists, and missed planted mutants even when every claim score is `+1`.
