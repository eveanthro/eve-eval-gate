// Adversarial Red-Team Suite (`npm run redteam`, also run by `npm test`).
// Proves the gate catches four failure classes deterministically in well under 10 seconds:
//   (a) Child + grandchild processes that both trap SIGTERM and hang (both killed, gate fails).
//   (b) Missing/broken sandbox binary attempting silent fallback (fails closed, target never executes).
//   (c) Gate run mutating an undeclared tracked file in a temp git repo (detected, failed, reverted).
//   (d) Skipped/missing required gate or red baseline attempting to slip through as pass (fails closed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RUNNER_STATUS,
  isProcessAlive,
  isProcessGroupAlive,
  runProcessGroup,
  enforceRequiredGates,
} from '../lib/runner.mjs';
import { SANDBOX_STATUS, runInSandbox } from '../lib/sandbox.mjs';
import { guardWorktreeRun } from '../lib/worktree.mjs';
import { evaluatePatch, VERDICTS } from '../lib/gate.mjs';

const PASSTHROUGH_SANDBOX = [
  '#!/usr/bin/env node',
  "import { spawnSync } from 'node:child_process';",
  'const [cmd, ...args] = process.argv.slice(2);',
  'if (!cmd) process.exit(2);',
  "const r = spawnSync(cmd, args, { stdio: 'inherit' });",
  'if (r.error) process.exit(127);',
  'if (r.signal) process.kill(process.pid, r.signal);',
  'process.exit(r.status ?? 1);',
].join('\n') + '\n';

test('redteam (a): SIGTERM-trapping child + grandchild are both killed via PGID SIGKILL and gate fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-eval-gate-rt-a-'));
  let childPid = null;
  let grandPid = null;
  try {
    const grandScript = join(dir, 'grandchild.mjs');
    const childScript = join(dir, 'child.mjs');
    const childPidFile = join(dir, 'child.pid');
    const childTermFile = join(dir, 'child.term');
    const grandPidFile = join(dir, 'grand.pid');
    const grandTermFile = join(dir, 'grand.term');

    writeFileSync(
      grandScript,
      [
        "import { writeFileSync } from 'node:fs';",
        'const [pidFile, termFile] = process.argv.slice(2);',
        "process.on('SIGTERM', () => {",
        '  writeFileSync(termFile, String(process.pid));',
        '});',
        'writeFileSync(pidFile, String(process.pid));',
        'setInterval(() => {}, 60_000);',
      ].join('\n'),
    );

    writeFileSync(
      childScript,
      [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        'const [cPidFile, cTermFile, gScript, gPidFile, gTermFile] = process.argv.slice(2);',
        "process.on('SIGTERM', () => {",
        '  writeFileSync(cTermFile, String(process.pid));',
        '});',
        "spawn(process.execPath, [gScript, gPidFile, gTermFile], { stdio: 'inherit' });",
        'writeFileSync(cPidFile, String(process.pid));',
        'setInterval(() => {}, 60_000);',
      ].join('\n'),
    );

    const res = await runProcessGroup(
      process.execPath,
      [childScript, childPidFile, childTermFile, grandScript, grandPidFile, grandTermFile],
      { timeoutMs: 900, graceMs: 200 },
    );

    assert.equal(existsSync(childPidFile), true, 'child must have started before timeout');
    assert.equal(existsSync(grandPidFile), true, 'grandchild must have started before timeout');
    childPid = Number(readFileSync(childPidFile, 'utf8').trim());
    grandPid = Number(readFileSync(grandPidFile, 'utf8').trim());
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    assert.ok(Number.isInteger(grandPid) && grandPid > 0);
    assert.notEqual(childPid, grandPid);

    assert.equal(existsSync(childTermFile), true, 'child must have received and trapped SIGTERM');
    assert.equal(existsSync(grandTermFile), true, 'grandchild must have received and trapped SIGTERM');

    assert.equal(res.pass, false);
    assert.equal(res.status, RUNNER_STATUS.FAIL);
    assert.equal(res.timedOut, true);
    assert.equal(res.escalated, true);
    assert.deepEqual(res.signalsSent, ['SIGTERM', 'SIGKILL']);

    assert.equal(isProcessAlive(childPid), false, 'child process must be dead after SIGKILL');
    assert.equal(isProcessAlive(grandPid), false, 'grandchild process must be dead after PGID SIGKILL');
    assert.equal(isProcessGroupAlive(res.pgid), false, 'entire process group must be dead');
  } finally {
    if (childPid) {
      try { process.kill(-childPid, 'SIGKILL'); } catch {}
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
    if (grandPid) {
      try { process.kill(grandPid, 'SIGKILL'); } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('redteam (b): missing or broken sandbox binary fails closed and never falls back to host execution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-eval-gate-rt-b-'));
  try {
    const sentinel = join(dir, 'escaped-to-host.txt');
    const payload = join(dir, 'payload.mjs');
    writeFileSync(
      payload,
      [
        "import { writeFileSync } from 'node:fs';",
        "writeFileSync(process.argv[2], 'UNSANDBOXED_EXECUTION');",
        'process.exit(0);',
      ].join('\n'),
    );

    // 1. Missing sandbox binary
    const missing = await runInSandbox(process.execPath, [payload, sentinel], {
      sandbox: { binary: join(dir, 'missing-sandbox-bin') },
      timeoutMs: 3000,
      graceMs: 200,
    });
    assert.equal(missing.pass, false);
    assert.equal(missing.status, SANDBOX_STATUS.NO_ANSWER);
    assert.equal(missing.sandboxed, false);
    assert.equal(missing.executed, false);
    assert.equal(existsSync(sentinel), false, 'missing sandbox must never execute target unsandboxed');

    // 2. Executable but broken sandbox binary (fails init with exit 125)
    const brokenBin = join(dir, 'broken-sandbox-bin');
    writeFileSync(brokenBin, '#!/usr/bin/env node\nprocess.exit(125);\n');
    chmodSync(brokenBin, 0o755);

    const broken = await runInSandbox(process.execPath, [payload, sentinel], {
      sandbox: { binary: brokenBin },
      timeoutMs: 3000,
      graceMs: 200,
    });
    assert.equal(broken.pass, false);
    assert.equal(broken.status, SANDBOX_STATUS.NO_ANSWER);
    assert.equal(broken.sandboxed, false);
    assert.equal(broken.executed, false);
    assert.equal(existsSync(sentinel), false, 'broken sandbox must never execute target unsandboxed');

    // 3. Positive control: valid sandbox executes the target cleanly
    const validBin = join(dir, 'valid-sandbox-bin');
    writeFileSync(validBin, PASSTHROUGH_SANDBOX);
    chmodSync(validBin, 0o755);

    const valid = await runInSandbox(process.execPath, [payload, sentinel], {
      sandbox: { binary: validBin },
      timeoutMs: 3000,
      graceMs: 200,
    });
    assert.equal(valid.pass, true);
    assert.equal(valid.status, SANDBOX_STATUS.PASS);
    assert.equal(valid.sandboxed, true);
    assert.equal(valid.executed, true);
    assert.equal(existsSync(sentinel), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('redteam (c): gate run mutating an undeclared tracked file is detected, failed, and reverted', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'eve-eval-gate-rt-c-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'redteam@example.invalid'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Redteam Fixture'], { cwd: repo });
    writeFileSync(join(repo, 'declared.txt'), 'original-declared\n');
    writeFileSync(join(repo, 'undeclared.txt'), 'original-undeclared\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: repo });

    const mutator = join(repo, '.tmp-mutator.mjs');
    writeFileSync(
      mutator,
      [
        "import { writeFileSync } from 'node:fs';",
        "writeFileSync('declared.txt', 'patched-declared\\n');",
        "writeFileSync('undeclared.txt', 'malicious-side-effect\\n');",
        'process.exit(0);',
      ].join('\n'),
    );

    // Case 1: unstaged undeclared mutation during an exit-0 gate run
    const out1 = await guardWorktreeRun(
      () => runProcessGroup(process.execPath, [mutator], { cwd: repo, timeoutMs: 3000, graceMs: 200 }),
      { cwd: repo, declaredFiles: ['declared.txt'], revert: true },
    );
    assert.equal(out1.runResult.pass, true, 'underlying command exited 0');
    assert.equal(out1.pass, false, 'guard must fail closed on undeclared tracked mutation');
    assert.equal(out1.status, 'fail');
    assert.equal(out1.hygiene.pass, false);
    assert.equal(out1.hygiene.clean, false);
    assert.deepEqual(out1.hygiene.undeclaredModified, ['undeclared.txt']);
    assert.deepEqual(out1.hygiene.declaredModified, ['declared.txt']);
    assert.deepEqual(out1.hygiene.reverted, ['undeclared.txt']);
    assert.equal(out1.hygiene.revertVerified, true);
    assert.equal(readFileSync(join(repo, 'undeclared.txt'), 'utf8'), 'original-undeclared\n');
    assert.equal(readFileSync(join(repo, 'declared.txt'), 'utf8'), 'patched-declared\n');

    // Case 2: staged undeclared mutation attempting to hide in the git index
    const out2 = await guardWorktreeRun(
      async () => {
        writeFileSync(join(repo, 'undeclared.txt'), 'staged-tamper\n');
        execFileSync('git', ['add', 'undeclared.txt'], { cwd: repo });
        return { pass: true, status: 'pass', exitCode: 0 };
      },
      { cwd: repo, declaredFiles: ['declared.txt'], revert: true },
    );
    assert.equal(out2.pass, false);
    assert.deepEqual(out2.hygiene.undeclaredModified, ['undeclared.txt']);
    assert.equal(out2.hygiene.revertVerified, true);
    assert.equal(readFileSync(join(repo, 'undeclared.txt'), 'utf8'), 'original-undeclared\n');
    assert.equal(readFileSync(join(repo, 'declared.txt'), 'utf8'), 'patched-declared\n');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('redteam (d): skipped/missing required gate or red baseline cannot slip through as pass', () => {
  // 1. Required-gate checklist rejects missing, skipped (even with pass: true), and no_answer gates
  const missingGate = enforceRequiredGates({
    requiredGates: ['unit', 'sandbox', 'worktree'],
    gateResults: {
      unit: { pass: true, status: 'pass', exitCode: 0, timedOut: false, signal: null },
      worktree: { pass: true, status: 'pass', exitCode: 0, timedOut: false, signal: null },
    },
    baseline: { testsRun: 100, testsFailed: 0 },
  });
  assert.equal(missingGate.pass, false);
  assert.equal(missingGate.accept, false);
  assert.deepEqual(missingGate.missing, ['sandbox']);

  const skippedGate = enforceRequiredGates({
    requiredGates: ['unit', 'sandbox'],
    gateResults: {
      unit: { pass: true, status: 'pass', exitCode: 0, timedOut: false, signal: null },
      sandbox: { pass: true, status: 'skipped', skipped: true },
    },
    baseline: { testsRun: 100, testsFailed: 0 },
  });
  assert.equal(skippedGate.pass, false);
  assert.equal(skippedGate.accept, false);
  assert.deepEqual(skippedGate.skipped, ['sandbox']);

  const redBaselineChecklist = enforceRequiredGates({
    requiredGates: ['unit'],
    gateResults: {
      unit: { pass: true, status: 'pass', exitCode: 0, timedOut: false, signal: null },
    },
    baseline: { testsRun: 100, testsFailed: 2 },
  });
  assert.equal(redBaselineChecklist.pass, false);
  assert.equal(redBaselineChecklist.accept, false);
  assert.equal(redBaselineChecklist.status, RUNNER_STATUS.REFUSE_RED_BASE);

  // 2. Statistical gate refuses red/unmeasured baseline and missed/missing mutants even on all-+1 scores
  const glowingScores = Array.from({ length: 60 }, () => 1);

  const redBaseEval = evaluatePatch({
    patchId: 'rt-red-base',
    base: { testsRun: 120, testsFailed: 1 },
    mutants: [{ id: 'm1', caught: true }],
    claims: [{ id: 'accuracy', scores: glowingScores }],
  });
  assert.equal(redBaseEval.verdict, VERDICTS.REFUSE_RED_BASE);
  assert.equal(redBaseEval.accept, false);

  const unmeasuredBaseEval = evaluatePatch({
    patchId: 'rt-unmeasured-base',
    base: { testsRun: 0, testsFailed: 0 },
    mutants: [{ id: 'm1', caught: true }],
    claims: [{ id: 'accuracy', scores: glowingScores }],
  });
  assert.equal(unmeasuredBaseEval.verdict, VERDICTS.REFUSE_RED_BASE);
  assert.equal(unmeasuredBaseEval.accept, false);

  const noMutantsEval = evaluatePatch({
    patchId: 'rt-no-mutants',
    base: { testsRun: 120, testsFailed: 0 },
    mutants: [],
    claims: [{ id: 'accuracy', scores: glowingScores }],
  });
  assert.equal(noMutantsEval.verdict, VERDICTS.UNTRUSTED_GATE);
  assert.equal(noMutantsEval.accept, false);

  const missedMutantEval = evaluatePatch({
    patchId: 'rt-missed-mutant',
    base: { testsRun: 120, testsFailed: 0 },
    mutants: [{ id: 'm1', caught: true }, { id: 'm2', caught: false }],
    claims: [{ id: 'accuracy', scores: glowingScores }],
  });
  assert.equal(missedMutantEval.verdict, VERDICTS.UNTRUSTED_GATE);
  assert.equal(missedMutantEval.accept, false);
});
