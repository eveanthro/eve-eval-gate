// worktree.mjs: fail-closed git-worktree cleanliness guard. Detects and optionally reverts
// any tracked file modified outside a patch's declared file list.
// Zero external dependencies, Node >=24 built-ins only.
import { posix } from 'node:path';
import { runProcessGroup } from './runner.mjs';

export function normalizeDeclaredFiles(declaredFiles) {
  if (!Array.isArray(declaredFiles)) {
    throw new TypeError('declaredFiles must be an array of relative file paths');
  }
  const out = new Set();
  for (let i = 0; i < declaredFiles.length; i += 1) {
    if (!(i in declaredFiles)) {
      throw new TypeError(`declaredFiles[${i}] must be a non-empty string`);
    }
    const raw = declaredFiles[i];
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new TypeError(`declaredFiles[${i}] must be a non-empty string`);
    }
    if (raw.includes('\0')) {
      throw new RangeError(`declaredFiles[${i}] contains a NUL byte`);
    }
    if (raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw)) {
      throw new RangeError(`declaredFiles[${i}] must be a relative path: ${raw}`);
    }
    const normalized = posix.normalize(raw.replace(/\\/g, '/'));
    if (normalized === '' || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
      throw new RangeError(`declaredFiles[${i}] escapes repository root: ${raw}`);
    }
    out.add(normalized);
  }
  return Array.from(out).sort();
}

export function parsePorcelainZ(stdout) {
  if (typeof stdout !== 'string' || stdout.length === 0) return [];
  const tokens = stdout.split('\0');
  const entries = [];
  let i = 0;
  while (i < tokens.length) {
    const rec = tokens[i];
    if (!rec) {
      i += 1;
      continue;
    }
    const indexStatus = rec[0] ?? ' ';
    const worktreeStatus = rec[1] ?? ' ';
    const path = rec.slice(3);
    const isRenameOrCopy = indexStatus === 'R' || indexStatus === 'C'
      || worktreeStatus === 'R' || worktreeStatus === 'C';
    if (isRenameOrCopy) {
      const origPath = tokens[i + 1] ?? null;
      entries.push({ indexStatus, worktreeStatus, path, origPath });
      i += 2;
    } else {
      entries.push({ indexStatus, worktreeStatus, path, origPath: null });
      i += 1;
    }
  }
  return entries;
}

export async function getTrackedChanges({ cwd = process.cwd(), timeoutMs = 10_000, graceMs = 1_000 } = {}) {
  const inside = await runProcessGroup('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd,
    timeoutMs,
    graceMs,
  });
  if (!inside.pass || inside.stdout.trim() !== 'true') {
    return {
      ok: false,
      status: 'no_answer',
      changes: [],
      reason: 'not-a-git-worktree',
    };
  }

  const st = await runProcessGroup('git', ['status', '--porcelain=v1', '-z', '-uno'], {
    cwd,
    timeoutMs,
    graceMs,
  });
  if (!st.pass) {
    return {
      ok: false,
      status: 'no_answer',
      changes: [],
      reason: `git-status-failed: ${st.reason}`,
    };
  }

  return {
    ok: true,
    status: 'pass',
    changes: parsePorcelainZ(st.stdout),
    reason: 'ok',
  };
}

function classifyChanges(changes, allowed) {
  const allSet = new Set();
  const declaredSet = new Set();
  const undeclaredSet = new Set();

  for (const c of changes) {
    const paths = c.origPath ? [c.path, c.origPath] : [c.path];
    for (const p of paths) {
      allSet.add(p);
      if (allowed.has(p)) declaredSet.add(p);
      else undeclaredSet.add(p);
    }
  }

  return {
    modifiedTracked: Array.from(allSet).sort(),
    declaredModified: Array.from(declaredSet).sort(),
    undeclaredModified: Array.from(undeclaredSet).sort(),
  };
}

export async function checkWorktreeHygiene({
  cwd = process.cwd(),
  declaredFiles = [],
  revert = false,
  timeoutMs = 10_000,
  graceMs = 1_000,
} = {}) {
  const allowed = new Set(normalizeDeclaredFiles(declaredFiles));
  const inspected = await getTrackedChanges({ cwd, timeoutMs, graceMs });

  if (!inspected.ok) {
    return {
      ok: false,
      pass: false,
      status: 'no_answer',
      clean: false,
      modifiedTracked: [],
      declaredModified: [],
      undeclaredModified: [],
      reverted: [],
      revertVerified: false,
      reason: inspected.reason,
    };
  }

  const { modifiedTracked, declaredModified, undeclaredModified } = classifyChanges(inspected.changes, allowed);

  if (undeclaredModified.length === 0) {
    return {
      ok: true,
      pass: true,
      status: 'pass',
      clean: true,
      modifiedTracked,
      declaredModified,
      undeclaredModified: [],
      reverted: [],
      revertVerified: true,
      reason: 'ok',
    };
  }

  let reverted = [];
  let revertVerified = false;

  if (revert) {
    const renameDestPaths = new Set();
    const addedPaths = new Set();
    const headPaths = new Set();

    for (const c of inspected.changes) {
      const isRenameOrCopy = c.indexStatus === 'R' || c.indexStatus === 'C';
      if (isRenameOrCopy) {
        if (!allowed.has(c.path)) renameDestPaths.add(c.path);
        if (c.origPath && !allowed.has(c.origPath)) headPaths.add(c.origPath);
      } else if (c.indexStatus === 'A') {
        if (!allowed.has(c.path)) addedPaths.add(c.path);
      } else {
        if (!allowed.has(c.path)) headPaths.add(c.path);
      }
    }

    if (renameDestPaths.size > 0) {
      await runProcessGroup('git', ['rm', '-f', '--', ...Array.from(renameDestPaths).sort()], {
        cwd,
        timeoutMs,
        graceMs,
      });
    }
    if (addedPaths.size > 0) {
      await runProcessGroup('git', ['reset', 'HEAD', '--', ...Array.from(addedPaths).sort()], {
        cwd,
        timeoutMs,
        graceMs,
      });
    }
    if (headPaths.size > 0) {
      await runProcessGroup('git', ['checkout', 'HEAD', '--', ...Array.from(headPaths).sort()], {
        cwd,
        timeoutMs,
        graceMs,
      });
    }

    const recheck = await getTrackedChanges({ cwd, timeoutMs, graceMs });
    if (recheck.ok) {
      const after = classifyChanges(recheck.changes, allowed);
      if (after.undeclaredModified.length === 0) {
        revertVerified = true;
        reverted = undeclaredModified.slice();
      } else {
        const remaining = new Set(after.undeclaredModified);
        reverted = undeclaredModified.filter((p) => !remaining.has(p));
      }
    }
  }

  return {
    ok: false,
    pass: false,
    status: 'fail',
    clean: false,
    modifiedTracked,
    declaredModified,
    undeclaredModified,
    reverted,
    revertVerified,
    reason: `undeclared-tracked-mutations: ${undeclaredModified.join(', ')}`,
  };
}

export async function guardWorktreeRun(fn, opts = {}) {
  if (typeof fn !== 'function') {
    throw new TypeError('fn must be a function');
  }
  const {
    cwd = process.cwd(),
    declaredFiles = [],
    revert = true,
    requireCleanBefore = false,
    timeoutMs = 10_000,
    graceMs = 1_000,
  } = opts;

  normalizeDeclaredFiles(declaredFiles);

  if (requireCleanBefore) {
    const pre = await checkWorktreeHygiene({ cwd, declaredFiles, revert: false, timeoutMs, graceMs });
    if (!pre.pass) {
      return {
        pass: false,
        status: pre.status,
        runResult: null,
        hygiene: pre,
      };
    }
  }

  let runResult;
  try {
    runResult = await fn();
  } catch (err) {
    await checkWorktreeHygiene({ cwd, declaredFiles, revert, timeoutMs, graceMs });
    throw err;
  }

  const hygiene = await checkWorktreeHygiene({ cwd, declaredFiles, revert, timeoutMs, graceMs });
  const pass = Boolean(runResult?.pass) && hygiene.pass;
  const status = pass
    ? 'pass'
    : (hygiene.status === 'no_answer' || runResult?.status === 'no_answer' ? 'no_answer' : 'fail');

  return {
    pass,
    status,
    runResult,
    hygiene,
  };
}
