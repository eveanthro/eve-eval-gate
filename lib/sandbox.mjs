// sandbox.mjs: fail-closed sandbox wrapper. Refuses (`no_answer`) whenever the configured
// isolation binary is missing, non-executable, or fails initialization — never falls back
// to unsandboxed host execution. Zero external dependencies, Node >=24 built-ins only.
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { runProcessGroup } from './runner.mjs';

export const SANDBOX_STATUS = Object.freeze({
  PASS: 'pass',
  FAIL: 'fail',
  NO_ANSWER: 'no_answer',
});

const IS_POSIX = process.platform !== 'win32';

function inspectCandidate(candidate) {
  let st;
  try {
    st = statSync(candidate);
  } catch {
    return { found: false, executable: false };
  }
  if (!st.isFile()) {
    return {
      found: true,
      executable: false,
      reason: 'sandbox-binary-not-executable',
      detail: `${candidate} is not a regular file`,
    };
  }
  if (IS_POSIX) {
    try {
      accessSync(candidate, constants.X_OK);
    } catch {
      return {
        found: true,
        executable: false,
        reason: 'sandbox-binary-not-executable',
        detail: `${candidate} is not executable`,
      };
    }
  }
  return { found: true, executable: true, path: candidate };
}

export function resolveBinary(binary, { env = process.env } = {}) {
  if (typeof binary !== 'string' || binary.trim() === '') {
    return {
      ok: false,
      reason: 'sandbox-not-configured',
      detail: 'sandbox binary must be a non-empty string',
    };
  }

  if (binary.includes('/') || binary.includes('\\')) {
    const candidate = resolve(binary);
    const check = inspectCandidate(candidate);
    if (!check.found) {
      return {
        ok: false,
        reason: 'sandbox-binary-missing',
        detail: `sandbox binary not found: ${binary}`,
      };
    }
    if (!check.executable) {
      return {
        ok: false,
        reason: check.reason,
        detail: check.detail,
      };
    }
    return { ok: true, path: check.path };
  }

  const pathVar = env?.PATH ?? env?.Path ?? '';
  const dirs = pathVar.split(delimiter).filter(Boolean);
  let nonExecHit = null;

  for (const dir of dirs) {
    const candidate = join(dir, binary);
    const check = inspectCandidate(candidate);
    if (check.executable) {
      return { ok: true, path: check.path };
    }
    if (check.found && !nonExecHit) {
      nonExecHit = check;
    }
  }

  if (nonExecHit) {
    return {
      ok: false,
      reason: nonExecHit.reason,
      detail: nonExecHit.detail,
    };
  }

  return {
    ok: false,
    reason: 'sandbox-binary-missing',
    detail: `sandbox binary not found in PATH: ${binary}`,
  };
}

export async function probeSandbox(sandbox, opts = {}) {
  if (!sandbox || typeof sandbox !== 'object' || typeof sandbox.binary !== 'string' || sandbox.binary.trim() === '') {
    return {
      ok: false,
      status: SANDBOX_STATUS.NO_ANSWER,
      reason: 'sandbox-not-configured',
      detail: 'sandbox.binary is required',
      binaryPath: null,
      probeResult: null,
    };
  }

  const resolved = resolveBinary(sandbox.binary, { env: opts?.env ?? process.env });
  if (!resolved.ok) {
    return {
      ok: false,
      status: SANDBOX_STATUS.NO_ANSWER,
      reason: resolved.reason,
      detail: resolved.detail,
      binaryPath: null,
      probeResult: null,
    };
  }

  const sandboxArgs = Array.isArray(sandbox.args) ? sandbox.args : [];
  const probeCommand = Array.isArray(sandbox.probeCommand)
    ? sandbox.probeCommand
    : [process.execPath, '-e', 'process.exit(0)'];
  const probeArgs = Array.isArray(sandbox.probeArgs)
    ? sandbox.probeArgs
    : [...sandboxArgs, ...probeCommand];

  const probeResult = await runProcessGroup(resolved.path, probeArgs, {
    cwd: opts?.cwd,
    env: opts?.env,
    timeoutMs: sandbox.probeTimeoutMs ?? 5_000,
    graceMs: opts?.graceMs ?? 500,
  });

  if (!probeResult.pass) {
    return {
      ok: false,
      status: SANDBOX_STATUS.NO_ANSWER,
      reason: 'sandbox-init-failed',
      detail: probeResult.reason,
      binaryPath: resolved.path,
      probeResult,
    };
  }

  return {
    ok: true,
    status: SANDBOX_STATUS.PASS,
    reason: 'ok',
    detail: null,
    binaryPath: resolved.path,
    probeResult,
  };
}

export async function runInSandbox(command, args = [], opts = {}) {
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

  if (!opts || typeof opts !== 'object' || !opts.sandbox) {
    return {
      pass: false,
      status: SANDBOX_STATUS.NO_ANSWER,
      sandboxed: false,
      executed: false,
      reason: 'sandbox-not-configured',
      probe: null,
      result: null,
    };
  }

  const probe = await probeSandbox(opts.sandbox, opts);
  if (!probe.ok) {
    // Fail closed: never fall back to running `command` outside the sandbox.
    return {
      pass: false,
      status: SANDBOX_STATUS.NO_ANSWER,
      sandboxed: false,
      executed: false,
      reason: probe.reason,
      probe,
      result: null,
    };
  }

  const sandboxArgs = Array.isArray(opts.sandbox.args) ? opts.sandbox.args : [];
  const res = await runProcessGroup(probe.binaryPath, [...sandboxArgs, command, ...args], {
    cwd: opts.cwd,
    env: opts.env,
    timeoutMs: opts.timeoutMs,
    graceMs: opts.graceMs,
    maxOutputBytes: opts.maxOutputBytes,
  });

  const status = res.pass
    ? SANDBOX_STATUS.PASS
    : (res.spawnError ? SANDBOX_STATUS.NO_ANSWER : SANDBOX_STATUS.FAIL);

  return {
    pass: res.pass,
    status,
    sandboxed: true,
    executed: true,
    reason: res.reason,
    probe,
    result: res,
  };
}
