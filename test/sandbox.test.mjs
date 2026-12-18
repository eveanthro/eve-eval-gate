import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SANDBOX_STATUS,
  resolveBinary,
  probeSandbox,
  runInSandbox,
} from '../lib/sandbox.mjs';

function makeExecutable(dir, name, body) {
  const p = join(dir, name);
  writeFileSync(p, body, 'utf8');
  chmodSync(p, 0o755);
  return p;
}

const PASSTHROUGH_WRAPPER = [
  '#!/usr/bin/env node',
  "import { spawnSync } from 'node:child_process';",
  'const [cmd, ...args] = process.argv.slice(2);',
  'if (!cmd) process.exit(2);',
  "const r = spawnSync(cmd, args, { stdio: 'inherit' });",
  'if (r.error) process.exit(127);',
  'if (r.signal) process.kill(process.pid, r.signal);',
  'process.exit(r.status ?? 1);',
].join('\n') + '\n';

test('resolveBinary: finds valid executable and refuses missing or non-executable targets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-eval-gate-sbx-res-'));
  try {
    const execPath = makeExecutable(dir, 'ok-bin', '#!/usr/bin/env node\nprocess.exit(0);\n');
    const nonExec = join(dir, 'no-exec');
    writeFileSync(nonExec, '#!/usr/bin/env node\nprocess.exit(0);\n');
    chmodSync(nonExec, 0o644);

    const found = resolveBinary(execPath);
    assert.equal(found.ok, true);
    assert.equal(found.path, execPath);

    const byPathEnv = resolveBinary('ok-bin', { env: { PATH: dir } });
    assert.equal(byPathEnv.ok, true);
    assert.equal(byPathEnv.path, execPath);

    const missing = resolveBinary(join(dir, 'does-not-exist'));
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'sandbox-binary-missing');

    const notExec = resolveBinary(nonExec);
    assert.equal(notExec.ok, false);
    assert.equal(notExec.reason, 'sandbox-binary-not-executable');

    const empty = resolveBinary('');
    assert.equal(empty.ok, false);
    assert.equal(empty.reason, 'sandbox-not-configured');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('probeSandbox: refuses missing, non-executable, failing, and timing-out sandbox binaries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-eval-gate-sbx-probe-'));
  try {
    const broken = makeExecutable(dir, 'broken-sbx', '#!/usr/bin/env node\nprocess.exit(125);\n');
    const hanging = makeExecutable(dir, 'hang-sbx', '#!/usr/bin/env node\nsetInterval(() => {}, 60_000);\n');
    const valid = makeExecutable(dir, 'valid-sbx', PASSTHROUGH_WRAPPER);

    const rNone = await probeSandbox(null);
    assert.equal(rNone.ok, false);
    assert.equal(rNone.status, SANDBOX_STATUS.NO_ANSWER);
    assert.equal(rNone.reason, 'sandbox-not-configured');

    const rMissing = await probeSandbox({ binary: join(dir, 'absent-sbx') });
    assert.equal(rMissing.ok, false);
    assert.equal(rMissing.status, SANDBOX_STATUS.NO_ANSWER);
    assert.equal(rMissing.reason, 'sandbox-binary-missing');

    const rBroken = await probeSandbox({ binary: broken });
    assert.equal(rBroken.ok, false);
    assert.equal(rBroken.status, SANDBOX_STATUS.NO_ANSWER);
    assert.equal(rBroken.reason, 'sandbox-init-failed');
    assert.equal(rBroken.probeResult.exitCode, 125);

    const rHang = await probeSandbox({ binary: hanging, probeTimeoutMs: 250 }, { graceMs: 100 });
    assert.equal(rHang.ok, false);
    assert.equal(rHang.status, SANDBOX_STATUS.NO_ANSWER);
    assert.equal(rHang.reason, 'sandbox-init-failed');
    assert.equal(rHang.probeResult.timedOut, true);

    const rValid = await probeSandbox({ binary: valid });
    assert.equal(rValid.ok, true);
    assert.equal(rValid.status, SANDBOX_STATUS.PASS);
    assert.equal(rValid.binaryPath, valid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runInSandbox: never falls back to host execution and forwards exit codes + timeouts when valid', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-eval-gate-sbx-run-'));
  try {
    const sentinel = join(dir, 'host-ran.txt');
    const target = join(dir, 'target.mjs');
    writeFileSync(
      target,
      [
        "import { writeFileSync } from 'node:fs';",
        'const [file, code] = process.argv.slice(2);',
        "writeFileSync(file, 'ran');",
        'process.exit(Number(code ?? 0));',
      ].join('\n'),
    );

    const unconfigured = await runInSandbox(process.execPath, [target, sentinel, '0'], {});
    assert.equal(unconfigured.pass, false);
    assert.equal(unconfigured.status, SANDBOX_STATUS.NO_ANSWER);
    assert.equal(unconfigured.sandboxed, false);
    assert.equal(unconfigured.executed, false);
    assert.equal(existsSync(sentinel), false, 'target must never run without configured sandbox');

    const broken = makeExecutable(dir, 'broken-sbx', '#!/usr/bin/env node\nprocess.exit(1);\n');
    const brokenRes = await runInSandbox(process.execPath, [target, sentinel, '0'], {
      sandbox: { binary: broken },
    });
    assert.equal(brokenRes.pass, false);
    assert.equal(brokenRes.status, SANDBOX_STATUS.NO_ANSWER);
    assert.equal(brokenRes.sandboxed, false);
    assert.equal(brokenRes.executed, false);
    assert.equal(existsSync(sentinel), false, 'target must never run when sandbox init fails');

    const valid = makeExecutable(dir, 'valid-sbx', PASSTHROUGH_WRAPPER);
    const failRes = await runInSandbox(process.execPath, [target, sentinel, '3'], {
      sandbox: { binary: valid },
    });
    assert.equal(failRes.pass, false);
    assert.equal(failRes.status, SANDBOX_STATUS.FAIL);
    assert.equal(failRes.sandboxed, true);
    assert.equal(failRes.executed, true);
    assert.equal(failRes.result.exitCode, 3);
    assert.equal(existsSync(sentinel), true);

    const passRes = await runInSandbox(process.execPath, [target, sentinel, '0'], {
      sandbox: { binary: valid },
    });
    assert.equal(passRes.pass, true);
    assert.equal(passRes.status, SANDBOX_STATUS.PASS);
    assert.equal(passRes.sandboxed, true);
    assert.equal(passRes.executed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
