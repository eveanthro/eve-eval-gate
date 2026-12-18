import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeDeclaredFiles,
  parsePorcelainZ,
  checkWorktreeHygiene,
  guardWorktreeRun,
} from '../lib/worktree.mjs';

function initTempRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'eve-eval-gate-wt-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test Runner'], { cwd: dir });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

test('normalizeDeclaredFiles: normalizes relative paths and rejects traversal or absolute paths', () => {
  assert.deepEqual(normalizeDeclaredFiles(['./b.txt', 'a/c.txt', 'b.txt']), ['a/c.txt', 'b.txt']);
  assert.deepEqual(normalizeDeclaredFiles([]), []);
  assert.throws(() => normalizeDeclaredFiles(null), TypeError);
  assert.throws(() => normalizeDeclaredFiles(['']), TypeError);
  assert.throws(() => normalizeDeclaredFiles(['../escape.txt']), RangeError);
  assert.throws(() => normalizeDeclaredFiles(['a/../../escape.txt']), RangeError);
  assert.throws(() => normalizeDeclaredFiles(['/etc/passwd']), RangeError);
});

test('parsePorcelainZ: parses modified, deleted, and renamed entries including spaces', () => {
  const sample = ' M src/app.mjs\0D  old file.txt\0R  new name.txt\0orig name.txt\0';
  const parsed = parsePorcelainZ(sample);
  assert.deepEqual(parsed, [
    { indexStatus: ' ', worktreeStatus: 'M', path: 'src/app.mjs', origPath: null },
    { indexStatus: 'D', worktreeStatus: ' ', path: 'old file.txt', origPath: null },
    { indexStatus: 'R', worktreeStatus: ' ', path: 'new name.txt', origPath: 'orig name.txt' },
  ]);
});

test('checkWorktreeHygiene: fails closed on non-git directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-eval-gate-nogit-'));
  try {
    const res = await checkWorktreeHygiene({ cwd: dir, declaredFiles: [] });
    assert.equal(res.ok, false);
    assert.equal(res.pass, false);
    assert.equal(res.status, 'no_answer');
    assert.equal(res.reason, 'not-a-git-worktree');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkWorktreeHygiene: passes when only declared files change; reports or reverts undeclared mutations', async () => {
  const repo = initTempRepo({
    'declared.txt': 'v1-declared\n',
    'secret.txt': 'v1-secret\n',
    'other.txt': 'v1-other\n',
  });
  try {
    // Only declared file modified -> PASS
    writeFileSync(join(repo, 'declared.txt'), 'v2-declared\n');
    const clean = await checkWorktreeHygiene({ cwd: repo, declaredFiles: ['declared.txt'], revert: false });
    assert.equal(clean.pass, true);
    assert.equal(clean.clean, true);
    assert.deepEqual(clean.declaredModified, ['declared.txt']);
    assert.deepEqual(clean.undeclaredModified, []);

    // Undeclared modification with revert: false -> FAIL and leave file untouched for inspection
    writeFileSync(join(repo, 'secret.txt'), 'tampered\n');
    const reportOnly = await checkWorktreeHygiene({ cwd: repo, declaredFiles: ['declared.txt'], revert: false });
    assert.equal(reportOnly.pass, false);
    assert.equal(reportOnly.clean, false);
    assert.equal(reportOnly.status, 'fail');
    assert.deepEqual(reportOnly.undeclaredModified, ['secret.txt']);
    assert.deepEqual(reportOnly.reverted, []);
    assert.equal(readFileSync(join(repo, 'secret.txt'), 'utf8'), 'tampered\n');

    // Undeclared deletion + staged rename with revert: true -> FAIL, revert undeclared, keep declared
    unlinkSync(join(repo, 'other.txt'));
    execFileSync('git', ['add', 'secret.txt'], { cwd: repo });
    const reverted = await checkWorktreeHygiene({ cwd: repo, declaredFiles: ['declared.txt'], revert: true });
    assert.equal(reverted.pass, false, 'even after revert, gate must fail closed');
    assert.equal(reverted.status, 'fail');
    assert.deepEqual(reverted.undeclaredModified, ['other.txt', 'secret.txt']);
    assert.deepEqual(reverted.reverted, ['other.txt', 'secret.txt']);
    assert.equal(reverted.revertVerified, true);
    assert.equal(readFileSync(join(repo, 'secret.txt'), 'utf8'), 'v1-secret\n');
    assert.equal(readFileSync(join(repo, 'other.txt'), 'utf8'), 'v1-other\n');
    assert.equal(readFileSync(join(repo, 'declared.txt'), 'utf8'), 'v2-declared\n');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('checkWorktreeHygiene: reverts staged undeclared rename without deleting declared files', async () => {
  const repo = initTempRepo({
    'declared.txt': 'dec-1\n',
    'keep.txt': 'keep-1\n',
  });
  try {
    writeFileSync(join(repo, 'declared.txt'), 'dec-2\n');
    execFileSync('git', ['mv', 'keep.txt', 'renamed.txt'], { cwd: repo });

    const res = await checkWorktreeHygiene({ cwd: repo, declaredFiles: ['declared.txt'], revert: true });
    assert.equal(res.pass, false);
    assert.equal(res.revertVerified, true);
    assert.equal(readFileSync(join(repo, 'keep.txt'), 'utf8'), 'keep-1\n');
    assert.equal(readFileSync(join(repo, 'declared.txt'), 'utf8'), 'dec-2\n');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('guardWorktreeRun: enforces requireCleanBefore and reverts even when wrapped fn throws', async () => {
  const repo = initTempRepo({
    'declared.txt': 'base-d\n',
    'undeclared.txt': 'base-u\n',
  });
  try {
    writeFileSync(join(repo, 'undeclared.txt'), 'pre-dirty\n');
    let fnCalled = false;
    const preFail = await guardWorktreeRun(
      async () => { fnCalled = true; return { pass: true }; },
      { cwd: repo, declaredFiles: ['declared.txt'], requireCleanBefore: true, revert: false },
    );
    assert.equal(fnCalled, false, 'fn must not run when requireCleanBefore detects dirty worktree');
    assert.equal(preFail.pass, false);
    assert.equal(preFail.status, 'fail');

    // Reset and test cleanup on throw
    execFileSync('git', ['checkout', 'HEAD', '--', 'undeclared.txt'], { cwd: repo });
    await assert.rejects(
      () => guardWorktreeRun(
        async () => {
          writeFileSync(join(repo, 'undeclared.txt'), 'mutated-before-throw\n');
          throw new Error('simulated crash');
        },
        { cwd: repo, declaredFiles: ['declared.txt'], revert: true },
      ),
      /simulated crash/,
    );
    assert.equal(readFileSync(join(repo, 'undeclared.txt'), 'utf8'), 'base-u\n');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
