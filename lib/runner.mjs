// runner.mjs: fail-closed detached process-group runner (SIGTERM -> SIGKILL escalation)
// and required-gate checklist enforcer. Zero external dependencies, Node >=24 built-ins only.
import { spawn } from 'node:child_process';

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_GRACE_MS = 5_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

export const RUNNER_STATUS = Object.freeze({
  PASS: 'pass',
  FAIL: 'fail',
  NO_ANSWER: 'no_answer',
  REFUSE_RED_BASE: 'refuse_red_base',
});

const IS_POSIX = process.platform !== 'win32';

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

export function isProcessGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  if (!IS_POSIX) return isProcessAlive(pgid);
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

export function killProcessGroup(pid, signal = 'SIGTERM') {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { sent: false, alreadyDead: true };
  }
  const target = IS_POSIX ? -pid : pid;
  try {
    process.kill(target, signal);
    return { sent: true, alreadyDead: false };
  } catch (err) {
    if (err && err.code === 'ESRCH') {
      return { sent: false, alreadyDead: true };
    }
    return { sent: false, alreadyDead: false, error: err };
  }
}

function waitForGroupExit(pgid, maxWaitMs = 500) {
  return new Promise((resolve) => {
    if (!pgid || !isProcessGroupAlive(pgid)) {
      resolve();
      return;
    }
    const deadline = Date.now() + maxWaitMs;
    const poll = setInterval(() => {
      if (!isProcessGroupAlive(pgid) || Date.now() >= deadline) {
        clearInterval(poll);
        resolve();
      }
    }, 10);
    poll.unref();
  });
}

function validateRunInputs(command, args, opts) {
  if (typeof command !== 'string' || command.trim() === '') {
    throw new TypeError('command must be a non-empty string');
  }
  if (!Array.isArray(args)) {
    throw new TypeError('args must be an array of strings');
  }
  for (let i = 0; i < args.length; i += 1) {
    if (typeof args[i] !== 'string') {
      throw new TypeError(`args[${i}] must be a string`);
    }
  }
  if (opts !== undefined && (opts === null || typeof opts !== 'object')) {
    throw new TypeError('opts must be an object');
  }
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const graceMs = opts?.graceMs ?? DEFAULT_GRACE_MS;
  const maxOutputBytes = opts?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('timeoutMs must be a positive finite number');
  }
  if (typeof graceMs !== 'number' || !Number.isFinite(graceMs) || graceMs < 0) {
    throw new RangeError('graceMs must be a non-negative finite number');
  }
  if (typeof maxOutputBytes !== 'number' || !Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new RangeError('maxOutputBytes must be a positive integer');
  }
  return { timeoutMs, graceMs, maxOutputBytes };
}

export async function runProcessGroup(command, args = [], opts = {}) {
  const { timeoutMs, graceMs, maxOutputBytes } = validateRunInputs(command, args, opts);
  const t0 = Date.now();

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let escalated = false;
    let childExited = false;
    let streamsClosed = false;
    let exitCode = null;
    let exitSignal = null;
    let spawnError = null;
    const signalsSent = [];

    const stdoutChunks = [];
    let stdoutBytes = 0;
    let stdoutTruncated = false;

    const stderrChunks = [];
    let stderrBytes = 0;
    let stderrTruncated = false;

    let timeoutTimer = null;
    let graceTimer = null;
    let gracePoll = null;

    const child = spawn(command, args, {
      cwd: opts?.cwd,
      env: opts?.env,
      detached: IS_POSIX,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const pid = child.pid ?? null;
    const pgid = pid;

    const clearTimers = () => {
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
      if (gracePoll) { clearInterval(gracePoll); gracePoll = null; }
    };

    const finalize = () => {
      if (settled) return;
      settled = true;
      clearTimers();

      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const durationMs = Date.now() - t0;

      // Fail-closed pass predicate: ONLY pass on clean exit 0 with no timeout, signal, or spawn error.
      const pass = exitCode === 0 && !timedOut && !exitSignal && !spawnError;
      const status = spawnError
        ? RUNNER_STATUS.NO_ANSWER
        : (pass ? RUNNER_STATUS.PASS : RUNNER_STATUS.FAIL);

      let reason = 'ok';
      if (spawnError) reason = `spawn-error: ${spawnError.code}`;
      else if (timedOut) reason = escalated ? 'timeout-sigkill-escalated' : 'timeout-sigterm';
      else if (exitSignal) reason = `terminated-by-signal: ${exitSignal}`;
      else if (exitCode !== 0) reason = `non-zero-exit: ${exitCode}`;

      resolve({
        pass,
        status,
        exitCode,
        signal: exitSignal,
        timedOut,
        escalated,
        signalsSent,
        pid,
        pgid,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        durationMs,
        spawnError,
        reason,
      });
    };

    const destroyStreams = () => {
      if (child.stdout && !child.stdout.destroyed) child.stdout.destroy();
      if (child.stderr && !child.stderr.destroyed) child.stderr.destroy();
    };

    const tryFinishAfterTimeout = () => {
      if (settled || !timedOut) return;
      if (childExited && !isProcessGroupAlive(pgid)) {
        if (!streamsClosed) destroyStreams();
        finalize();
      }
    };

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        if (stdoutBytes >= maxOutputBytes) {
          stdoutTruncated = true;
          return;
        }
        const remaining = maxOutputBytes - stdoutBytes;
        if (chunk.length <= remaining) {
          stdoutChunks.push(chunk);
          stdoutBytes += chunk.length;
        } else {
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutBytes += remaining;
          stdoutTruncated = true;
        }
      });
    }

    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (stderrBytes >= maxOutputBytes) {
          stderrTruncated = true;
          return;
        }
        const remaining = maxOutputBytes - stderrBytes;
        if (chunk.length <= remaining) {
          stderrChunks.push(chunk);
          stderrBytes += chunk.length;
        } else {
          stderrChunks.push(chunk.subarray(0, remaining));
          stderrBytes += remaining;
          stderrTruncated = true;
        }
      });
    }

    child.on('error', (err) => {
      spawnError = {
        code: typeof err?.code === 'string' ? err.code : 'SPAWN_ERROR',
        message: err?.message ?? String(err),
      };
      finalize();
    });

    child.on('exit', (code, sig) => {
      childExited = true;
      exitCode = code;
      exitSignal = sig;
      if (timedOut) {
        tryFinishAfterTimeout();
      }
    });

    child.on('close', (code, sig) => {
      streamsClosed = true;
      childExited = true;
      if (exitCode === null && code !== null) exitCode = code;
      if (exitSignal === null && sig !== null) exitSignal = sig;

      if (!timedOut) {
        finalize();
      } else {
        tryFinishAfterTimeout();
      }
    });

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      const term = killProcessGroup(pid, 'SIGTERM');
      if (term.sent || !term.alreadyDead) {
        signalsSent.push('SIGTERM');
      }

      if (childExited && !isProcessGroupAlive(pgid)) {
        destroyStreams();
        finalize();
        return;
      }

      gracePoll = setInterval(() => {
        tryFinishAfterTimeout();
      }, 20);
      gracePoll.unref();

      graceTimer = setTimeout(async () => {
        if (settled) return;
        if (gracePoll) { clearInterval(gracePoll); gracePoll = null; }

        if (childExited && !isProcessGroupAlive(pgid)) {
          destroyStreams();
          finalize();
          return;
        }

        const kill = killProcessGroup(pid, 'SIGKILL');
        if (kill.sent || !kill.alreadyDead) {
          escalated = true;
          signalsSent.push('SIGKILL');
        }
        destroyStreams();
        await waitForGroupExit(pgid, 500);
        finalize();
      }, graceMs);
      graceTimer.unref();
    }, timeoutMs);
    timeoutTimer.unref();
  });
}

export function enforceRequiredGates({ requiredGates, gateResults, baseline } = {}) {
  if (!Array.isArray(requiredGates) || requiredGates.length === 0) {
    throw new TypeError('requiredGates must be a non-empty array of gate IDs');
  }
  const seen = new Set();
  for (let i = 0; i < requiredGates.length; i += 1) {
    const id = requiredGates[i];
    if (typeof id !== 'string' || id.trim() === '') {
      throw new TypeError(`requiredGates[${i}] must be a non-empty string`);
    }
    if (seen.has(id)) {
      throw new RangeError(`duplicate required gate id: ${id}`);
    }
    seen.add(id);
  }
  if (gateResults === null || typeof gateResults !== 'object') {
    throw new TypeError('gateResults must be an object');
  }

  if (baseline !== undefined) {
    if (baseline === null || typeof baseline !== 'object') {
      throw new TypeError('baseline must be an object when provided');
    }
    const testsRun = baseline.testsRun;
    const testsFailed = baseline.testsFailed;
    const badCounts = !Number.isInteger(testsRun) || testsRun <= 0
      || !Number.isInteger(testsFailed) || testsFailed !== 0;
    if (baseline.pass === false || badCounts) {
      const detail = baseline.pass === false
        ? 'baseline-failed: baseline.pass is false'
        : (!Number.isInteger(testsRun) || testsRun <= 0
          ? 'unmeasured-baseline: testsRun must be a positive integer'
          : `red-baseline: ${testsFailed} of ${testsRun} baseline tests failed`);
      return {
        pass: false,
        accept: false,
        status: RUNNER_STATUS.REFUSE_RED_BASE,
        missing: [],
        skipped: [],
        noAnswer: [],
        failed: [],
        violations: ['red-baseline'],
        reasons: [detail],
      };
    }
  }

  const missing = [];
  const skipped = [];
  const noAnswer = [];
  const failed = [];
  const reasons = [];

  for (const id of requiredGates) {
    const entry = Object.hasOwn(gateResults, id) ? gateResults[id] : undefined;
    if (!entry || typeof entry !== 'object') {
      missing.push(id);
      reasons.push(`missing-required-gate: ${id}`);
      continue;
    }
    if (entry.status === 'skipped' || entry.skipped === true) {
      skipped.push(id);
      reasons.push(`skipped-required-gate: ${id}`);
      continue;
    }
    if (entry.status === RUNNER_STATUS.NO_ANSWER) {
      noAnswer.push(id);
      reasons.push(`no-answer-required-gate: ${id}`);
      continue;
    }
    const badResult = entry.pass !== true
      || entry.timedOut === true
      || entry.signal != null
      || (entry.exitCode !== undefined && entry.exitCode !== 0)
      || (entry.status !== undefined && entry.status !== RUNNER_STATUS.PASS);
    if (badResult) {
      failed.push(id);
      reasons.push(`failed-required-gate: ${id}`);
    }
  }

  const violations = [...missing, ...skipped, ...noAnswer, ...failed];
  const pass = violations.length === 0;
  const onlyNoAnswer = !pass && noAnswer.length > 0 && missing.length === 0 && skipped.length === 0 && failed.length === 0;
  const status = pass
    ? RUNNER_STATUS.PASS
    : (onlyNoAnswer ? RUNNER_STATUS.NO_ANSWER : RUNNER_STATUS.FAIL);

  return {
    pass,
    accept: pass,
    status,
    missing,
    skipped,
    noAnswer,
    failed,
    violations,
    reasons,
  };
}
