import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_GRACE_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  RUNNER_STATUS,
  isProcessAlive,
  isProcessGroupAlive,
  runProcessGroup,
  enforceRequiredGates,
} from '../lib/runner.mjs';

test('runner exports sensible defaults and frozen statuses', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 30_000);
  assert.equal(DEFAULT_GRACE_MS, 5_000);
  assert.equal(DEFAULT_MAX_OUTPUT_BYTES, 1024 * 1024);
  assert.equal(RUNNER_STATUS.PASS, 'pass');
  assert.equal(RUNNER_STATUS.FAIL, 'fail');
  assert.equal(RUNNER_STATUS.NO_ANSWER, 'no_answer');
  assert.equal(RUNNER_STATUS.REFUSE_RED_BASE, 'refuse_red_base');
  assert.ok(Object.isFrozen(RUNNER_STATUS));
});

test('runProcessGroup: passes only when exitCode === 0 && !timedOut && !signal', async () => {
  const ok = await runProcessGroup(process.execPath, ['-e', 'console.log("hello"); process.exit(0);'], {
    timeoutMs: 5000,
    graceMs: 200,
  });
  assert.equal(ok.pass, true);
  assert.equal(ok.status, RUNNER_STATUS.PASS);
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.signal, null);
  assert.equal(ok.timedOut, false);
  assert.equal(ok.escalated, false);
  assert.deepEqual(ok.signalsSent, []);
  assert.equal(ok.stdout.trim(), 'hello');
  assert.equal(ok.spawnError, null);
  assert.ok(Number.isInteger(ok.pid) && ok.pid > 0);
  assert.equal(ok.pgid, ok.pid);
  assert.equal(isProcessAlive(ok.pid), false);
});

test('runProcessGroup: non-zero exit code fails closed', async () => {
  const res = await runProcessGroup(process.execPath, ['-e', 'console.error("boom"); process.exit(7);'], {
    timeoutMs: 5000,
    graceMs: 200,
  });
  assert.equal(res.pass, false);
  assert.equal(res.status, RUNNER_STATUS.FAIL);
  assert.equal(res.exitCode, 7);
  assert.equal(res.signal, null);
  assert.equal(res.timedOut, false);
  assert.equal(res.stderr.trim(), 'boom');
});

test('runProcessGroup: self-signaled termination (SIGKILL) fails closed', async () => {
  const res = await runProcessGroup(process.execPath, ['-e', 'process.kill(process.pid, "SIGKILL");'], {
    timeoutMs: 5000,
    graceMs: 200,
  });
  assert.equal(res.pass, false);
  assert.equal(res.status, RUNNER_STATUS.FAIL);
  assert.equal(res.exitCode, null);
  assert.equal(res.signal, 'SIGKILL');
  assert.equal(res.timedOut, false);
});

test('runProcessGroup: clean SIGTERM exit on timeout fails closed without SIGKILL escalation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-eval-gate-runner-'));
  try {
    const script = join(dir, 'term-clean.mjs');
    const marker = join(dir, 'got-term.txt');
    writeFileSync(
      script,
      [
        "import { writeFileSync } from 'node:fs';",
        'const marker = process.argv[2];',
        "process.on('SIGTERM', () => {",
        "  writeFileSync(marker, 'term');",
        '  process.exit(0);', // adversarial: exits 0 on SIGTERM! Runner must STILL fail because timedOut === true
        '});',
        'setInterval(() => {}, 60_000);',
      ].join('\n'),
    );
    const res = await runProcessGroup(process.execPath, [script, marker], {
      timeoutMs: 400,
      graceMs: 1000,
    });
    assert.equal(existsSync(marker), true, 'child should have received SIGTERM');
    assert.equal(res.timedOut, true);
    assert.equal(res.pass, false, 'exit 0 after timeout must still fail closed');
    assert.equal(res.status, RUNNER_STATUS.FAIL);
    assert.equal(res.escalated, false);
    assert.deepEqual(res.signalsSent, ['SIGTERM']);
    assert.equal(isProcessGroupAlive(res.pgid), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runProcessGroup: orphan grandchild trapping SIGTERM after parent exits still escalates to SIGKILL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-eval-gate-orphan-'));
  let grandPid = null;
  try {
    const grandScript = join(dir, 'grand.mjs');
    const parentScript = join(dir, 'parent.mjs');
    const grandPidFile = join(dir, 'grand.pid');
    const grandTermFile = join(dir, 'grand.term');
    writeFileSync(
      grandScript,
      [
        "import { writeFileSync } from 'node:fs';",
        'const [pidFile, termFile] = process.argv.slice(2);',
        "process.on('SIGTERM', () => { writeFileSync(termFile, String(process.pid)); });",
        'writeFileSync(pidFile, String(process.pid));',
        'setInterval(() => {}, 60_000);',
      ].join('\n'),
    );
    writeFileSync(
      parentScript,
      [
        "import { spawn } from 'node:child_process';",
        'const [gs, pf, tf] = process.argv.slice(2);',
        "process.on('SIGTERM', () => process.exit(0));",
        "spawn(process.execPath, [gs, pf, tf], { stdio: 'inherit' });",
        'setInterval(() => {}, 60_000);',
      ].join('\n'),
    );

    const res = await runProcessGroup(process.execPath, [parentScript, grandScript, grandPidFile, grandTermFile], {
      timeoutMs: 800,
      graceMs: 200,
    });
    assert.equal(existsSync(grandPidFile), true, 'grandchild should have started');
    grandPid = Number(readFileSync(grandPidFile, 'utf8').trim());
    assert.ok(Number.isInteger(grandPid) && grandPid > 0);
    assert.equal(existsSync(grandTermFile), true, 'grandchild should have trapped SIGTERM');
    assert.equal(res.pass, false);
    assert.equal(res.timedOut, true);
    assert.equal(res.escalated, true);
    assert.deepEqual(res.signalsSent, ['SIGTERM', 'SIGKILL']);
    assert.equal(isProcessAlive(grandPid), false, 'grandchild must be dead after PGID SIGKILL');
    assert.equal(isProcessGroupAlive(res.pgid), false);
  } finally {
    if (grandPid) {
      try { process.kill(grandPid, 'SIGKILL'); } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runProcessGroup: spawn error resolves fail-closed with no_answer', async () => {
  const res = await runProcessGroup(join(tmpdir(), 'nonexistent-binary-eve-eval-gate-999999'), [], {
    timeoutMs: 2000,
    graceMs: 200,
  });
  assert.equal(res.pass, false);
  assert.equal(res.status, RUNNER_STATUS.NO_ANSWER);
  assert.equal(res.exitCode, null);
  assert.ok(res.spawnError && typeof res.spawnError.code === 'string');
});

test('runProcessGroup: caps stdout and stderr at maxOutputBytes', async () => {
  const res = await runProcessGroup(
    process.execPath,
    ['-e', 'process.stdout.write("a".repeat(2048)); process.stderr.write("b".repeat(2048));'],
    { timeoutMs: 5000, graceMs: 200, maxOutputBytes: 256 },
  );
  assert.equal(res.pass, true);
  assert.equal(res.stdoutTruncated, true);
  assert.equal(res.stderrTruncated, true);
  assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 256);
  assert.ok(Buffer.byteLength(res.stderr, 'utf8') <= 256);
});

test('runProcessGroup: rejects invalid inputs synchronously/via rejected promise', async () => {
  await assert.rejects(() => runProcessGroup('', []), TypeError);
  await assert.rejects(() => runProcessGroup(process.execPath, [123]), TypeError);
  await assert.rejects(() => runProcessGroup(process.execPath, [], { timeoutMs: 0 }), RangeError);
  await assert.rejects(() => runProcessGroup(process.execPath, [], { graceMs: -1 }), RangeError);
  await assert.rejects(() => runProcessGroup(process.execPath, [], { maxOutputBytes: 0 }), RangeError);
});

test('enforceRequiredGates: enforces required checklist, skips, no_answer, and baseline', () => {
  const ok = enforceRequiredGates({
    requiredGates: ['unit', 'lint'],
    gateResults: {
      unit: { pass: true, status: 'pass', exitCode: 0, timedOut: false, signal: null },
      lint: { pass: true, status: 'pass', exitCode: 0, timedOut: false, signal: null },
    },
    baseline: { testsRun: 50, testsFailed: 0 },
  });
  assert.equal(ok.pass, true);
  assert.equal(ok.accept, true);
  assert.equal(ok.status, RUNNER_STATUS.PASS);
  assert.deepEqual(ok.violations, []);

  const missing = enforceRequiredGates({
    requiredGates: ['unit', 'lint'],
    gateResults: { unit: { pass: true, status: 'pass', exitCode: 0 } },
  });
  assert.equal(missing.pass, false);
  assert.equal(missing.accept, false);
  assert.deepEqual(missing.missing, ['lint']);

  const skippedSmuggle = enforceRequiredGates({
    requiredGates: ['unit', 'lint'],
    gateResults: {
      unit: { pass: true, status: 'pass', exitCode: 0 },
      lint: { pass: true, status: 'skipped' },
    },
  });
  assert.equal(skippedSmuggle.pass, false);
  assert.deepEqual(skippedSmuggle.skipped, ['lint']);

  const timedOutSmuggle = enforceRequiredGates({
    requiredGates: ['unit'],
    gateResults: {
      unit: { pass: true, status: 'pass', exitCode: 0, timedOut: true },
    },
  });
  assert.equal(timedOutSmuggle.pass, false);
  assert.deepEqual(timedOutSmuggle.failed, ['unit']);

  const noAns = enforceRequiredGates({
    requiredGates: ['sandbox'],
    gateResults: {
      sandbox: { pass: false, status: 'no_answer' },
    },
  });
  assert.equal(noAns.pass, false);
  assert.equal(noAns.status, RUNNER_STATUS.NO_ANSWER);
  assert.deepEqual(noAns.noAnswer, ['sandbox']);

  const redBase = enforceRequiredGates({
    requiredGates: ['unit'],
    gateResults: { unit: { pass: true, status: 'pass', exitCode: 0 } },
    baseline: { testsRun: 50, testsFailed: 1 },
  });
  assert.equal(redBase.pass, false);
  assert.equal(redBase.accept, false);
  assert.equal(redBase.status, RUNNER_STATUS.REFUSE_RED_BASE);

  const emptyBase = enforceRequiredGates({
    requiredGates: ['unit'],
    gateResults: { unit: { pass: true, status: 'pass', exitCode: 0 } },
    baseline: { testsRun: 0, testsFailed: 0 },
  });
  assert.equal(emptyBase.pass, false);
  assert.equal(emptyBase.status, RUNNER_STATUS.REFUSE_RED_BASE);

  assert.throws(() => enforceRequiredGates({ requiredGates: [], gateResults: {} }), TypeError);
  assert.throws(() => enforceRequiredGates({ requiredGates: ['a', 'a'], gateResults: {} }), RangeError);
});
