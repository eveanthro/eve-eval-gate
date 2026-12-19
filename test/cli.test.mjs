// End-to-end tests for bin/eve-eval-gate.mjs (zero-dependency fail-closed CLI).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJSON } from '../lib/gate.mjs';
import { isProcessAlive } from '../lib/runner.mjs';
import { formatDeterministicJson } from '../bin/eve-eval-gate.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(ROOT, 'bin', 'eve-eval-gate.mjs');

function runCliSubprocess(args, { cwd = ROOT, direct = false, cliPath = CLI_PATH } = {}) {
  assert.equal(existsSync(cliPath), true, `CLI entrypoint must exist: ${cliPath}`);
  const cmd = direct ? cliPath : process.execPath;
  const cmdArgs = direct ? args : [cliPath, ...args];
  return spawnSync(cmd, cmdArgs, {
    cwd,
    encoding: 'utf8',
    timeout: 20_000,
  });
}

function parseCanonicalStdout(stdout, label) {
  assert.equal(stdout.endsWith('\n'), true, `${label}: stdout must end with newline`);
  const trimmed = stdout.slice(0, -1);
  assert.equal(trimmed.includes('\n'), false, `${label}: canonical JSON must be single-line`);
  const parsed = JSON.parse(trimmed);
  assert.equal(trimmed, canonicalJSON(parsed), `${label}: stdout must match canonicalJSON(parsed)`);
  return parsed;
}

function initTempRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'eve-eval-gate-cli-wt-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'cli-test@example.invalid'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'CLI Test'], { cwd: dir });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

test('cli binary exists, has node shebang, and is executable', () => {
  assert.equal(existsSync(CLI_PATH), true, 'bin/eve-eval-gate.mjs must exist');
  const content = readFileSync(CLI_PATH, 'utf8');
  assert.equal(content.startsWith('#!/usr/bin/env node\n'), true, 'CLI must start with #!/usr/bin/env node');
  const mode = statSync(CLI_PATH).mode;
  assert.notEqual(mode & 0o111, 0, 'bin/eve-eval-gate.mjs must be executable');
});

test('formatDeterministicJson: recursively sorts keys, emits single-line canonical JSON, and rejects non-finite numbers', () => {
  const out = formatDeterministicJson({ z: 1, a: { c: 2, b: [3, { y: 4, x: 5 }] } });
  assert.equal(out, '{"a":{"b":[3,{"x":5,"y":4}],"c":2},"z":1}\n');
  assert.throws(() => formatDeterministicJson({ bad: Number.NaN }), RangeError);
  assert.throws(() => formatDeterministicJson({ bad: Number.POSITIVE_INFINITY }), RangeError);
});

test('cli global options: --help, --version, missing subcommand, unknown subcommand', () => {
  const help = runCliSubprocess(['--help'], { direct: true });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /\bredteam\b/);
  assert.match(help.stdout, /\brun\b/);
  assert.match(help.stdout, /\bworktree-check\b/);

  const shortHelp = runCliSubprocess(['-h']);
  assert.equal(shortHelp.status, 0);
  assert.equal(shortHelp.stdout, help.stdout);

  const ver = runCliSubprocess(['--version']);
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout, '0.3.0\n');

  const shortVer = runCliSubprocess(['-v']);
  assert.equal(shortVer.status, 0);
  assert.equal(shortVer.stdout, '0.3.0\n');

  const empty = runCliSubprocess([]);
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /usage/i);

  const unknown = runCliSubprocess(['not-a-subcommand']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown command/i);
});

test('cli redteam: runs bundled red-team suite from any cwd and fails closed on errors', () => {
  const outsideDir = mkdtempSync(join(tmpdir(), 'eve-eval-gate-cli-rt-'));
  try {
    const ok = runCliSubprocess(['redteam'], { cwd: outsideDir, direct: true });
    assert.equal(ok.status, 0, `redteam should pass from external cwd; stderr=${ok.stderr}`);
    assert.match(ok.stdout, /redteam \(a\)/, 'redteam must actually execute scenario (a)');
    assert.match(ok.stdout, /redteam \(b\)/, 'redteam must actually execute scenario (b)');
    assert.match(ok.stdout, /redteam \(c\)/, 'redteam must actually execute scenario (c)');
    assert.match(ok.stdout, /redteam \(d\)/, 'redteam must actually execute scenario (d)');
    assert.match(ok.stdout, /\bpass 4\b/, 'redteam must report 4 passing tests');
    assert.match(ok.stdout, /\bfail 0\b/, 'redteam must report 0 failing tests');

    const help = runCliSubprocess(['redteam', '--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /redteam/i);

    const badFlag = runCliSubprocess(['redteam', '--bogus']);
    assert.equal(badFlag.status, 2);
    assert.match(badFlag.stderr, /unknown option/i);

    // Isolated temp package clone to verify fail-closed exit codes (1 on failing test, 3 on missing suite)
    const fakePkg = join(outsideDir, 'pkg');
    mkdirSync(join(fakePkg, 'bin'), { recursive: true });
    const fakeCli = join(fakePkg, 'bin', 'eve-eval-gate.mjs');
    copyFileSync(CLI_PATH, fakeCli);
    chmodSync(fakeCli, 0o755);
    copyFileSync(join(ROOT, 'package.json'), join(fakePkg, 'package.json'));
    symlinkSync(join(ROOT, 'lib'), join(fakePkg, 'lib'));

    // Missing test/redteam.test.mjs -> exit 3 (no_answer)
    const missingSuite = runCliSubprocess(['redteam'], { cwd: outsideDir, cliPath: fakeCli });
    assert.equal(missingSuite.status, 3, 'missing redteam test suite must fail closed with exit 3');
    assert.match(missingSuite.stderr, /missing/i);

    // Failing test/redteam.test.mjs -> exit 1 (fail)
    mkdirSync(join(fakePkg, 'test'), { recursive: true });
    writeFileSync(
      join(fakePkg, 'test', 'redteam.test.mjs'),
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('planted fail', () => { assert.fail('forced redteam failure'); });\n",
    );
    const failedSuite = runCliSubprocess(['redteam'], { cwd: outsideDir, cliPath: fakeCli });
    assert.equal(failedSuite.status, 1, 'failing redteam test suite must fail closed with exit 1');
  } finally {
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('cli run: passing command exits 0 with byte-for-byte deterministic canonical JSON', () => {
  const args = [
    'run',
    '--timeout', '5000',
    '--grace', '200',
    '--',
    process.execPath,
    '-e',
    'process.stdout.write("hello\\n"); process.stderr.write("warn\\n");',
  ];
  const r1 = runCliSubprocess(args);
  const r2 = runCliSubprocess(args);

  assert.equal(r1.status, 0);
  assert.equal(r2.status, 0);
  assert.equal(r1.stdout, r2.stdout, 'repeated deterministic runs must emit byte-for-byte identical JSON');

  const payload = parseCanonicalStdout(r1.stdout, 'run pass');
  assert.equal(payload.schema, 'eve-eval-gate/cli-run/v1');
  assert.equal(payload.ok, true);
  assert.equal(payload.pass, true);
  assert.equal(payload.status, 'pass');
  assert.equal(payload.exitCode, 0);
  assert.equal(payload.signal, null);
  assert.equal(payload.timedOut, false);
  assert.equal(payload.escalated, false);
  assert.deepEqual(payload.signalsSent, []);
  assert.equal(payload.spawnError, null);
  assert.equal(payload.stdout, 'hello\n');
  assert.equal(payload.stderr, 'warn\n');
  assert.equal(payload.stdoutTruncated, false);
  assert.equal(payload.stderrTruncated, false);
  assert.equal(payload.timeoutMs, 5000);
  assert.equal(payload.graceMs, 200);
  assert.equal(payload.reason, 'ok');
  assert.equal('pid' in payload, false, 'non-deterministic pid must not be emitted');
  assert.equal('pgid' in payload, false, 'non-deterministic pgid must not be emitted');
  assert.equal('durationMs' in payload, false, 'non-deterministic durationMs must not be emitted');
  assert.equal('cwd' in payload, false, 'host cwd path must not be emitted');

  // Target command args after first -- (including inner -- and flag names) pass verbatim
  const script = 'process.stdout.write(JSON.stringify(process.argv.slice(1)));';
  const forwarded = runCliSubprocess([
    'run',
    '--timeout=4000',
    '--grace=150',
    '--',
    process.execPath,
    '-e',
    script,
    '--',
    '--',
    '--timeout', '999999',
    '--grace', '0',
  ]);
  assert.equal(forwarded.status, 0);
  const fwdJson = parseCanonicalStdout(forwarded.stdout, 'run arg forwarding');
  assert.equal(fwdJson.timeoutMs, 4000);
  assert.equal(fwdJson.graceMs, 150);
  assert.deepEqual(fwdJson.args, ['-e', script, '--', '--', '--timeout', '999999', '--grace', '0']);
  assert.deepEqual(JSON.parse(fwdJson.stdout), ['--', '--timeout', '999999', '--grace', '0']);
});

test('cli run: non-zero exit and signal termination fail closed with exit 1', () => {
  const nonZero = runCliSubprocess([
    'run', '--timeout', '5000', '--grace', '200', '--',
    process.execPath, '-e', 'process.stderr.write("err\\n"); process.exit(7);',
  ]);
  assert.equal(nonZero.status, 1);
  const nz = parseCanonicalStdout(nonZero.stdout, 'run non-zero');
  assert.equal(nz.ok, false);
  assert.equal(nz.pass, false);
  assert.equal(nz.status, 'fail');
  assert.equal(nz.exitCode, 7);
  assert.equal(nz.signal, null);
  assert.equal(nz.timedOut, false);
  assert.equal(nz.stderr, 'err\n');

  const killed = runCliSubprocess([
    'run', '--timeout', '5000', '--grace', '200', '--',
    process.execPath, '-e', 'process.kill(process.pid, "SIGKILL");',
  ]);
  assert.equal(killed.status, 1);
  const kl = parseCanonicalStdout(killed.stdout, 'run signal');
  assert.equal(kl.ok, false);
  assert.equal(kl.pass, false);
  assert.equal(kl.status, 'fail');
  assert.equal(kl.exitCode, null);
  assert.equal(kl.signal, 'SIGKILL');
  assert.equal(kl.timedOut, false);
});

test('cli run: timeout escalates PGID SIGKILL on SIGTERM-trapping tree and fails closed even on SIGTERM exit 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-eval-gate-cli-to-'));
  let childPid = null;
  let grandPid = null;
  try {
    // Case 1: SIGTERM-trapping child + grandchild
    const grandScript = join(dir, 'grand.mjs');
    const childScript = join(dir, 'child.mjs');
    const cPidFile = join(dir, 'c.pid');
    const gPidFile = join(dir, 'g.pid');

    writeFileSync(
      grandScript,
      [
        "import { writeFileSync } from 'node:fs';",
        "process.on('SIGTERM', () => {});",
        'writeFileSync(process.argv[2], String(process.pid));',
        'setInterval(() => {}, 60_000);',
      ].join('\n'),
    );
    writeFileSync(
      childScript,
      [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "process.on('SIGTERM', () => {});",
        "spawn(process.execPath, [process.argv[3], process.argv[4]], { stdio: 'inherit' });",
        'writeFileSync(process.argv[2], String(process.pid));',
        'setInterval(() => {}, 60_000);',
      ].join('\n'),
    );

    const res = runCliSubprocess([
      'run', '--timeout', '800', '--grace', '200', '--',
      process.execPath, childScript, cPidFile, grandScript, gPidFile,
    ]);
    assert.equal(res.status, 1);
    const out = parseCanonicalStdout(res.stdout, 'run timeout sigkill');
    assert.equal(out.ok, false);
    assert.equal(out.pass, false);
    assert.equal(out.status, 'fail');
    assert.equal(out.timedOut, true);
    assert.equal(out.escalated, true);
    assert.deepEqual(out.signalsSent, ['SIGTERM', 'SIGKILL']);

    assert.equal(existsSync(cPidFile), true);
    assert.equal(existsSync(gPidFile), true);
    childPid = Number(readFileSync(cPidFile, 'utf8').trim());
    grandPid = Number(readFileSync(gPidFile, 'utf8').trim());
    assert.equal(isProcessAlive(childPid), false, 'child must be dead');
    assert.equal(isProcessAlive(grandPid), false, 'grandchild must be dead');

    // Case 2: Adversarial child traps SIGTERM and exits 0 -> STILL fails closed with exit 1
    const sneaky = join(dir, 'sneaky.mjs');
    writeFileSync(
      sneaky,
      "process.on('SIGTERM', () => process.exit(0));\nsetInterval(() => {}, 60_000);\n",
    );
    const sneakyRes = runCliSubprocess([
      'run', '--timeout', '400', '--grace', '1000', '--',
      process.execPath, sneaky,
    ]);
    assert.equal(sneakyRes.status, 1, 'exit 0 after SIGTERM timeout must still fail closed with exit 1');
    const sneakyOut = parseCanonicalStdout(sneakyRes.stdout, 'run sneaky sigterm exit 0');
    assert.equal(sneakyOut.ok, false);
    assert.equal(sneakyOut.pass, false);
    assert.equal(sneakyOut.status, 'fail');
    assert.equal(sneakyOut.timedOut, true);
    assert.equal(sneakyOut.escalated, false);
    assert.deepEqual(sneakyOut.signalsSent, ['SIGTERM']);
  } finally {
    if (childPid) { try { process.kill(-childPid, 'SIGKILL'); } catch {} }
    if (grandPid) { try { process.kill(grandPid, 'SIGKILL'); } catch {} }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli run: spawn error fails closed with exit 3 and status no_answer', () => {
  const missingBin = join(tmpdir(), 'eve-eval-gate-nonexistent-binary-99999');
  const res = runCliSubprocess(['run', '--timeout', '2000', '--grace', '200', '--', missingBin]);
  assert.equal(res.status, 3);
  const out = parseCanonicalStdout(res.stdout, 'run spawn error');
  assert.equal(out.schema, 'eve-eval-gate/cli-run/v1');
  assert.equal(out.ok, false);
  assert.equal(out.pass, false);
  assert.equal(out.status, 'no_answer');
  assert.equal(out.exitCode, null);
  assert.equal(out.spawnError?.code, 'ENOENT');
});

test('cli run: invalid options or missing separator fail closed with exit 2 and deterministic error JSON', () => {
  const help = runCliSubprocess(['run', '--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--timeout/);

  const badCases = [
    ['run', '--timeout', '5000', process.execPath, '-e', 'process.exit(0)'],
    ['run', '--timeout', '5000', '--'],
    ['run'],
    ['run', '--timeout', '0', '--', process.execPath, '-e', '0'],
    ['run', '--timeout', '-5', '--', process.execPath, '-e', '0'],
    ['run', '--timeout', 'abc', '--', process.execPath, '-e', '0'],
    ['run', '--timeout', '100ms', '--', process.execPath, '-e', '0'],
    ['run', '--timeout', '--', process.execPath, '-e', '0'],
    ['run', '--timeout'],
    ['run', '--grace', '-1', '--', process.execPath, '-e', '0'],
    ['run', '--grace', 'NaN', '--', process.execPath, '-e', '0'],
    ['run', '--grace'],
    ['run', '--max-output-bytes', '0', '--', process.execPath, '-e', '0'],
    ['run', '--max-output-bytes', '12.5', '--', process.execPath, '-e', '0'],
    ['run', '--unknown-flag', '--', process.execPath, '-e', '0'],
  ];

  for (const args of badCases) {
    const res = runCliSubprocess(args);
    assert.equal(res.status, 2, `expected exit 2 for ${JSON.stringify(args)}, got ${res.status}`);
    const out = parseCanonicalStdout(res.stdout, `run bad args ${JSON.stringify(args)}`);
    assert.equal(out.schema, 'eve-eval-gate/cli-run/v1');
    assert.equal(out.ok, false);
    assert.equal(out.pass, false);
    assert.equal(out.status, 'error');
    assert.equal(typeof out.reason, 'string');
    assert.ok(out.reason.length > 0);
  }
});

test('cli worktree-check: clean and declared-only worktree passes with exit 0 and deterministic JSON', () => {
  const repo = initTempRepo({
    'declared.txt': 'v1-declared\n',
    'other.txt': 'v1-other\n',
    'undeclared.txt': 'v1-undeclared\n',
  });
  try {
    // Clean repo with omitted --declared -> exit 0
    const cleanOmitted = runCliSubprocess(['worktree-check'], { cwd: repo });
    assert.equal(cleanOmitted.status, 0);
    const co = parseCanonicalStdout(cleanOmitted.stdout, 'worktree clean omitted');
    assert.equal(co.schema, 'eve-eval-gate/cli-worktree-check/v1');
    assert.equal(co.ok, true);
    assert.equal(co.pass, true);
    assert.equal(co.status, 'pass');
    assert.equal(co.clean, true);
    assert.deepEqual(co.declaredFiles, []);
    assert.equal(co.revert, false);

    // Clean repo with explicit empty --declared "" -> exit 0
    const cleanEmpty = runCliSubprocess(['worktree-check', '--declared', ''], { cwd: repo });
    assert.equal(cleanEmpty.status, 0);
    assert.equal(cleanEmpty.stdout, cleanOmitted.stdout);

    // Modify only declared file; unsorted --declared list still yields canonical sorted output
    writeFileSync(join(repo, 'declared.txt'), 'v2-declared\n');
    const r1 = runCliSubprocess(['worktree-check', '--declared', 'other.txt,declared.txt', '--cwd', repo]);
    const r2 = runCliSubprocess(['worktree-check', '--declared=declared.txt', '--declared=other.txt', `--cwd=${repo}`]);
    assert.equal(r1.status, 0);
    assert.equal(r2.status, 0);
    assert.equal(r1.stdout, r2.stdout, 'worktree-check JSON must be byte-for-byte deterministic regardless of flag order');

    const out = parseCanonicalStdout(r1.stdout, 'worktree declared-only');
    assert.equal(out.ok, true);
    assert.equal(out.pass, true);
    assert.equal(out.status, 'pass');
    assert.equal(out.clean, true);
    assert.deepEqual(out.declaredFiles, ['declared.txt', 'other.txt']);
    assert.deepEqual(out.declaredModified, ['declared.txt']);
    assert.deepEqual(out.undeclaredModified, []);
    assert.deepEqual(out.reverted, []);
    assert.equal(out.revert, false);
    assert.equal(out.revertVerified, true);
    assert.equal('cwd' in out, false, 'host cwd path must not be emitted');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('cli worktree-check: undeclared mutations fail closed with exit 1 both with and without --revert', () => {
  const repo = initTempRepo({
    'declared.txt': 'v1-declared\n',
    'undeclared.txt': 'v1-undeclared\n',
  });
  try {
    writeFileSync(join(repo, 'declared.txt'), 'v2-declared\n');
    writeFileSync(join(repo, 'undeclared.txt'), 'tampered\n');

    // Omitted --declared flags every modified file and fails closed with exit 1
    const omitted = runCliSubprocess(['worktree-check'], { cwd: repo });
    assert.equal(omitted.status, 1);
    const om = parseCanonicalStdout(omitted.stdout, 'worktree omitted declared fail');
    assert.equal(om.pass, false);
    assert.deepEqual(om.undeclaredModified, ['declared.txt', 'undeclared.txt']);

    // Without --revert: fails closed with exit 1, leaves file for inspection
    const inspectOnly = runCliSubprocess(['worktree-check', '--declared', 'declared.txt'], { cwd: repo });
    assert.equal(inspectOnly.status, 1);
    const io = parseCanonicalStdout(inspectOnly.stdout, 'worktree inspect-only fail');
    assert.equal(io.ok, false);
    assert.equal(io.pass, false);
    assert.equal(io.status, 'fail');
    assert.equal(io.clean, false);
    assert.equal(io.revert, false);
    assert.equal(io.revertVerified, false);
    assert.deepEqual(io.declaredModified, ['declared.txt']);
    assert.deepEqual(io.undeclaredModified, ['undeclared.txt']);
    assert.deepEqual(io.reverted, []);
    assert.equal(readFileSync(join(repo, 'undeclared.txt'), 'utf8'), 'tampered\n');

    // Stage tamper + run WITH --revert: restores undeclared, preserves declared, STILL exits 1
    execFileSync('git', ['add', 'undeclared.txt'], { cwd: repo });
    const reverted = runCliSubprocess(['worktree-check', '--declared', 'declared.txt', '--revert'], { cwd: repo });
    assert.equal(reverted.status, 1, 'worktree-check --revert must still fail closed with exit 1');
    const rv = parseCanonicalStdout(reverted.stdout, 'worktree revert fail');
    assert.equal(rv.ok, false);
    assert.equal(rv.pass, false);
    assert.equal(rv.status, 'fail');
    assert.equal(rv.clean, false);
    assert.equal(rv.revert, true);
    assert.equal(rv.revertVerified, true);
    assert.deepEqual(rv.undeclaredModified, ['undeclared.txt']);
    assert.deepEqual(rv.reverted, ['undeclared.txt']);
    assert.equal(readFileSync(join(repo, 'undeclared.txt'), 'utf8'), 'v1-undeclared\n');
    assert.equal(readFileSync(join(repo, 'declared.txt'), 'utf8'), 'v2-declared\n');

    // Subsequent check after revert now passes cleanly with exit 0
    const after = runCliSubprocess(['worktree-check', '--declared', 'declared.txt'], { cwd: repo });
    assert.equal(after.status, 0);
    const af = parseCanonicalStdout(after.stdout, 'worktree post-revert pass');
    assert.equal(af.pass, true);
    assert.equal(af.clean, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('cli worktree-check: non-git directory fails closed with exit 3 and status no_answer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-eval-gate-cli-nogit-'));
  try {
    const res = runCliSubprocess(['worktree-check', '--declared', 'a.txt', '--cwd', dir]);
    assert.equal(res.status, 3);
    const out = parseCanonicalStdout(res.stdout, 'worktree non-git');
    assert.equal(out.schema, 'eve-eval-gate/cli-worktree-check/v1');
    assert.equal(out.ok, false);
    assert.equal(out.pass, false);
    assert.equal(out.clean, false);
    assert.equal(out.status, 'no_answer');
    assert.equal(out.reason, 'not-a-git-worktree');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli worktree-check: invalid --declared paths or flags fail closed with exit 2 and error JSON', () => {
  const help = runCliSubprocess(['worktree-check', '--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--declared/);

  const badCases = [
    ['worktree-check', '--declared', '../escape.txt'],
    ['worktree-check', '--declared', '/abs/path.txt'],
    ['worktree-check', '--declared', 'a.txt,,b.txt'],
    ['worktree-check', '--declared', 'a.txt,'],
    ['worktree-check', '--declared', ',a.txt'],
    ['worktree-check', '--declared'],
    ['worktree-check', '--declared', '--revert'],
    ['worktree-check', '--unknown'],
    ['worktree-check', 'positional-arg.txt'],
    ['worktree-check', '--timeout', '0'],
    ['worktree-check', '--grace', '-1'],
  ];

  for (const args of badCases) {
    const res = runCliSubprocess(args);
    assert.equal(res.status, 2, `expected exit 2 for ${JSON.stringify(args)}, got ${res.status}`);
    const out = parseCanonicalStdout(res.stdout, `worktree bad args ${JSON.stringify(args)}`);
    assert.equal(out.schema, 'eve-eval-gate/cli-worktree-check/v1');
    assert.equal(out.ok, false);
    assert.equal(out.pass, false);
    assert.equal(out.clean, false);
    assert.equal(out.status, 'error');
    assert.equal(typeof out.reason, 'string');
    assert.ok(out.reason.length > 0);
  }
});
