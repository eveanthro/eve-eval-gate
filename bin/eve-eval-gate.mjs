#!/usr/bin/env node
// eve-eval-gate CLI: zero-dependency fail-closed interface for red-team self-test,
// detached PGID execution, and Git worktree hygiene checking. Node >=24 built-ins only.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { canonicalJSON } from '../lib/gate.mjs';
import {
  DEFAULT_GRACE_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  RUNNER_STATUS,
  runProcessGroup,
} from '../lib/runner.mjs';
import { checkWorktreeHygiene, normalizeDeclaredFiles } from '../lib/worktree.mjs';

export const EXIT_CODES = Object.freeze({
  PASS: 0,
  FAIL: 1,
  USAGE_ERROR: 2,
  NO_ANSWER: 3,
});

export const CLI_SCHEMAS = Object.freeze({
  RUN: 'eve-eval-gate/cli-run/v1',
  WORKTREE_CHECK: 'eve-eval-gate/cli-worktree-check/v1',
});

const DEFAULT_WORKTREE_TIMEOUT_MS = 10_000;
const DEFAULT_WORKTREE_GRACE_MS = 1_000;
const DEFAULT_REDTEAM_TEST_PATH = fileURLToPath(new URL('../test/redteam.test.mjs', import.meta.url));
const PKG_JSON_PATH = new URL('../package.json', import.meta.url);

function readPackageVersion() {
  const pkg = JSON.parse(readFileSync(PKG_JSON_PATH, 'utf8'));
  return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
}

export function formatDeterministicJson(payload) {
  return `${canonicalJSON(payload)}\n`;
}

const GLOBAL_HELP = [
  'Usage: eve-eval-gate <command> [options]',
  '',
  'Commands:',
  '  redteam                                                Run the adversarial red-team self-test',
  '  run [--timeout <ms>] [--grace <ms>] -- <cmd...>        Run command in a fail-closed PGID (canonical JSON)',
  '  worktree-check [--declared <f1,f2>] [--revert]         Verify Git worktree hygiene (canonical JSON)',
  '',
  'Global options:',
  '  -h, --help      Show help',
  '  -v, --version   Show version',
  '',
  'Exit codes: 0=pass, 1=fail, 2=usage/manifest error, 3=no_answer',
].join('\n') + '\n';

const REDTEAM_HELP = [
  'Usage: eve-eval-gate redteam',
  '',
  'Runs the bundled adversarial red-team self-test suite.',
  'Exit codes: 0=pass, 1=fail, 2=usage error, 3=no_answer',
].join('\n') + '\n';

const RUN_HELP = [
  'Usage: eve-eval-gate run [--timeout <ms>] [--grace <ms>] [--cwd <dir>] [--max-output-bytes <n>] -- <cmd...>',
  '',
  'Runs <cmd...> in a detached POSIX process group with SIGTERM -> SIGKILL escalation',
  'and emits single-line canonical JSON on stdout (omitting pid/pgid/durationMs/cwd).',
  'Exit codes: 0=pass, 1=fail, 2=usage error, 3=no_answer',
].join('\n') + '\n';

const WORKTREE_HELP = [
  'Usage: eve-eval-gate worktree-check [--declared <file1,file2>] [--revert] [--cwd <dir>] [--timeout <ms>] [--grace <ms>]',
  '',
  'Checks tracked Git mutations against declared relative files and emits single-line canonical JSON.',
  'When --declared is omitted, zero tracked mutations are allowed.',
  'When --revert is set, undeclared tracked mutations are reverted to HEAD and the check still fails closed (exit 1).',
  'Exit codes: 0=pass, 1=fail, 2=usage/manifest error, 3=no_answer',
].join('\n') + '\n';

function parseStrictNumber(raw, { name, allowZero = false, integer = false }) {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { error: `invalid-option: ${name} requires a numeric value` };
  }
  const pattern = integer ? /^\d+$/ : /^\d+(?:\.\d+)?$/;
  if (!pattern.test(raw)) {
    return { error: `invalid-option: ${name} must be a ${allowZero ? 'non-negative' : 'positive'} ${integer ? 'integer' : 'number'}: ${raw}` };
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || (integer && !Number.isSafeInteger(value))) {
    return { error: `invalid-option: ${name} is out of range: ${raw}` };
  }
  if (allowZero ? value < 0 : value <= 0) {
    return { error: `invalid-option: ${name} must be ${allowZero ? '>= 0' : '> 0'}: ${raw}` };
  }
  return { value };
}

function splitOptionToken(token) {
  const eq = token.indexOf('=');
  if (eq === -1) return { flag: token, inlineValue: undefined };
  return { flag: token.slice(0, eq), inlineValue: token.slice(eq + 1) };
}

function consumeOptionValue(tokens, index, inlineValue, flag, { allowEmpty = false } = {}) {
  if (inlineValue !== undefined) {
    if (!allowEmpty && inlineValue.length === 0) {
      return { error: `missing-option-value: ${flag} requires a value` };
    }
    return { value: inlineValue, nextIndex: index };
  }
  if (index + 1 >= tokens.length) {
    return { error: `missing-option-value: ${flag} requires a value` };
  }
  const next = tokens[index + 1];
  if (next === '--' || next.startsWith('--') || next === '-h' || next === '-v') {
    return { error: `missing-option-value: ${flag} requires a value` };
  }
  if (!allowEmpty && next.length === 0) {
    return { error: `missing-option-value: ${flag} requires a non-empty value` };
  }
  return { value: next, nextIndex: index + 1 };
}

export function parseRunArgs(argv) {
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let graceMs = DEFAULT_GRACE_MS;
  let maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES;
  let cwd = process.cwd();

  const sepIndex = argv.indexOf('--');
  const pre = sepIndex === -1 ? argv : argv.slice(0, sepIndex);

  for (let i = 0; i < pre.length; i += 1) {
    const token = pre[i];
    if (token === '--help' || token === '-h') {
      return { help: true };
    }
    const { flag, inlineValue } = splitOptionToken(token);
    if (flag === '--timeout') {
      const taken = consumeOptionValue(pre, i, inlineValue, '--timeout');
      if (taken.error) return { ok: false, error: taken.error, timeoutMs, graceMs };
      const parsed = parseStrictNumber(taken.value, { name: '--timeout', allowZero: false });
      if (parsed.error) return { ok: false, error: parsed.error, timeoutMs, graceMs };
      timeoutMs = parsed.value;
      i = taken.nextIndex;
    } else if (flag === '--grace') {
      const taken = consumeOptionValue(pre, i, inlineValue, '--grace');
      if (taken.error) return { ok: false, error: taken.error, timeoutMs, graceMs };
      const parsed = parseStrictNumber(taken.value, { name: '--grace', allowZero: true });
      if (parsed.error) return { ok: false, error: parsed.error, timeoutMs, graceMs };
      graceMs = parsed.value;
      i = taken.nextIndex;
    } else if (flag === '--max-output-bytes') {
      const taken = consumeOptionValue(pre, i, inlineValue, '--max-output-bytes');
      if (taken.error) return { ok: false, error: taken.error, timeoutMs, graceMs };
      const parsed = parseStrictNumber(taken.value, { name: '--max-output-bytes', allowZero: false, integer: true });
      if (parsed.error) return { ok: false, error: parsed.error, timeoutMs, graceMs };
      maxOutputBytes = parsed.value;
      i = taken.nextIndex;
    } else if (flag === '--cwd') {
      const taken = consumeOptionValue(pre, i, inlineValue, '--cwd');
      if (taken.error) return { ok: false, error: taken.error, timeoutMs, graceMs };
      cwd = taken.value;
      i = taken.nextIndex;
    } else if (token.startsWith('-')) {
      return { ok: false, error: `unknown-option: ${flag}`, timeoutMs, graceMs };
    } else {
      return { ok: false, error: 'missing-command-separator: pass target command after --', timeoutMs, graceMs };
    }
  }

  if (sepIndex === -1) {
    return { ok: false, error: 'missing-command-separator: pass target command after --', timeoutMs, graceMs };
  }

  const cmdTokens = argv.slice(sepIndex + 1);
  if (cmdTokens.length === 0 || typeof cmdTokens[0] !== 'string' || cmdTokens[0].trim() === '') {
    return { ok: false, error: 'missing-command: provide a command after --', timeoutMs, graceMs };
  }

  return {
    ok: true,
    timeoutMs,
    graceMs,
    maxOutputBytes,
    cwd,
    command: cmdTokens[0],
    args: cmdTokens.slice(1),
  };
}

export function parseWorktreeArgs(argv) {
  const rawDeclared = [];
  let revert = false;
  let cwd = process.cwd();
  let timeoutMs = DEFAULT_WORKTREE_TIMEOUT_MS;
  let graceMs = DEFAULT_WORKTREE_GRACE_MS;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      return { help: true };
    }
    const { flag, inlineValue } = splitOptionToken(token);
    if (flag === '--declared') {
      const taken = consumeOptionValue(argv, i, inlineValue, '--declared', { allowEmpty: true });
      if (taken.error) return { ok: false, error: taken.error, revert };
      if (taken.value.length > 0) {
        const parts = taken.value.split(',');
        for (const part of parts) {
          if (part.trim() === '') {
            return { ok: false, error: `invalid-declared-files: empty path segment in ${taken.value}`, revert };
          }
          rawDeclared.push(part);
        }
      }
      i = taken.nextIndex;
    } else if (flag === '--revert') {
      if (inlineValue !== undefined) {
        return { ok: false, error: 'invalid-option: --revert does not accept a value', revert };
      }
      revert = true;
    } else if (flag === '--cwd') {
      const taken = consumeOptionValue(argv, i, inlineValue, '--cwd');
      if (taken.error) return { ok: false, error: taken.error, revert };
      cwd = taken.value;
      i = taken.nextIndex;
    } else if (flag === '--timeout') {
      const taken = consumeOptionValue(argv, i, inlineValue, '--timeout');
      if (taken.error) return { ok: false, error: taken.error, revert };
      const parsed = parseStrictNumber(taken.value, { name: '--timeout', allowZero: false });
      if (parsed.error) return { ok: false, error: parsed.error, revert };
      timeoutMs = parsed.value;
      i = taken.nextIndex;
    } else if (flag === '--grace') {
      const taken = consumeOptionValue(argv, i, inlineValue, '--grace');
      if (taken.error) return { ok: false, error: taken.error, revert };
      const parsed = parseStrictNumber(taken.value, { name: '--grace', allowZero: true });
      if (parsed.error) return { ok: false, error: parsed.error, revert };
      graceMs = parsed.value;
      i = taken.nextIndex;
    } else if (token.startsWith('-')) {
      return { ok: false, error: `unknown-option: ${flag}`, revert };
    } else {
      return { ok: false, error: `unexpected-argument: ${token}`, revert };
    }
  }

  let declaredFiles;
  try {
    declaredFiles = normalizeDeclaredFiles(rawDeclared);
  } catch (err) {
    return {
      ok: false,
      error: `invalid-declared-files: ${err instanceof Error ? err.message : String(err)}`,
      revert,
    };
  }

  return {
    ok: true,
    declaredFiles,
    revert,
    cwd,
    timeoutMs,
    graceMs,
  };
}

async function handleRedteam(argv, io, opts = {}) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    io.stdout.write(REDTEAM_HELP);
    return EXIT_CODES.PASS;
  }
  if (argv.length > 0) {
    io.stderr.write(`Unknown option for redteam: ${argv[0]}\n${REDTEAM_HELP}`);
    return EXIT_CODES.USAGE_ERROR;
  }

  const testPath = opts.redteamTestPath ?? DEFAULT_REDTEAM_TEST_PATH;
  if (!existsSync(testPath)) {
    io.stderr.write(`Missing red-team test suite: ${testPath}\n`);
    return EXIT_CODES.NO_ANSWER;
  }

  return new Promise((resolve) => {
    let settled = false;
    const done = (code) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };

    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    delete childEnv.NODE_TEST_WORKER_ID;

    const child = spawn(process.execPath, ['--test', testPath], {
      env: childEnv,
      stdio: 'inherit',
      windowsHide: true,
    });

    child.on('error', (err) => {
      io.stderr.write(`Failed to launch red-team test suite: ${err?.message ?? String(err)}\n`);
      done(EXIT_CODES.NO_ANSWER);
    });

    child.on('close', (code, signal) => {
      if (code === 0 && signal === null) {
        done(EXIT_CODES.PASS);
      } else {
        done(EXIT_CODES.FAIL);
      }
    });
  });
}

async function handleRun(argv, io) {
  const parsed = parseRunArgs(argv);
  if (parsed.help) {
    io.stdout.write(RUN_HELP);
    return EXIT_CODES.PASS;
  }

  if (!parsed.ok) {
    io.stdout.write(formatDeterministicJson({
      args: [],
      command: null,
      escalated: false,
      exitCode: null,
      graceMs: parsed.graceMs ?? DEFAULT_GRACE_MS,
      ok: false,
      pass: false,
      reason: parsed.error,
      schema: CLI_SCHEMAS.RUN,
      signal: null,
      signalsSent: [],
      spawnError: null,
      status: 'error',
      stderr: '',
      stderrTruncated: false,
      stdout: '',
      stdoutTruncated: false,
      timedOut: false,
      timeoutMs: parsed.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    }));
    return EXIT_CODES.USAGE_ERROR;
  }

  const res = await runProcessGroup(parsed.command, parsed.args, {
    cwd: parsed.cwd,
    timeoutMs: parsed.timeoutMs,
    graceMs: parsed.graceMs,
    maxOutputBytes: parsed.maxOutputBytes,
  });

  // Fail-closed pass gate: ONLY pass on clean exit 0 with no timeout, signal, or spawn error.
  const pass = res.pass === true
    && res.status === RUNNER_STATUS.PASS
    && res.exitCode === 0
    && res.timedOut === false
    && res.signal === null
    && res.spawnError === null;

  const status = pass
    ? RUNNER_STATUS.PASS
    : (res.status === RUNNER_STATUS.NO_ANSWER || res.spawnError !== null
      ? RUNNER_STATUS.NO_ANSWER
      : RUNNER_STATUS.FAIL);

  io.stdout.write(formatDeterministicJson({
    args: parsed.args,
    command: parsed.command,
    escalated: Boolean(res.escalated),
    exitCode: res.exitCode,
    graceMs: parsed.graceMs,
    ok: pass,
    pass,
    reason: res.reason,
    schema: CLI_SCHEMAS.RUN,
    signal: res.signal,
    signalsSent: res.signalsSent,
    spawnError: res.spawnError,
    status,
    stderr: res.stderr,
    stderrTruncated: Boolean(res.stderrTruncated),
    stdout: res.stdout,
    stdoutTruncated: Boolean(res.stdoutTruncated),
    timedOut: Boolean(res.timedOut),
    timeoutMs: parsed.timeoutMs,
  }));

  if (pass) return EXIT_CODES.PASS;
  if (status === RUNNER_STATUS.NO_ANSWER) return EXIT_CODES.NO_ANSWER;
  return EXIT_CODES.FAIL;
}

async function handleWorktreeCheck(argv, io) {
  const parsed = parseWorktreeArgs(argv);
  if (parsed.help) {
    io.stdout.write(WORKTREE_HELP);
    return EXIT_CODES.PASS;
  }

  if (!parsed.ok) {
    io.stdout.write(formatDeterministicJson({
      clean: false,
      declaredFiles: [],
      declaredModified: [],
      modifiedTracked: [],
      ok: false,
      pass: false,
      reason: parsed.error,
      revert: Boolean(parsed.revert),
      revertVerified: false,
      reverted: [],
      schema: CLI_SCHEMAS.WORKTREE_CHECK,
      status: 'error',
      undeclaredModified: [],
    }));
    return EXIT_CODES.USAGE_ERROR;
  }

  const res = await checkWorktreeHygiene({
    cwd: parsed.cwd,
    declaredFiles: parsed.declaredFiles,
    revert: parsed.revert,
    timeoutMs: parsed.timeoutMs,
    graceMs: parsed.graceMs,
  });

  // Fail-closed pass gate: ONLY pass when worktree is clean with zero undeclared tracked mutations.
  const pass = res.pass === true
    && res.ok === true
    && res.status === 'pass'
    && res.clean === true
    && Array.isArray(res.undeclaredModified)
    && res.undeclaredModified.length === 0;

  const status = pass
    ? 'pass'
    : (res.status === 'no_answer' ? 'no_answer' : 'fail');

  io.stdout.write(formatDeterministicJson({
    clean: pass && res.clean === true,
    declaredFiles: parsed.declaredFiles,
    declaredModified: res.declaredModified,
    modifiedTracked: res.modifiedTracked,
    ok: pass,
    pass,
    reason: res.reason,
    revert: parsed.revert,
    revertVerified: Boolean(res.revertVerified),
    reverted: res.reverted,
    schema: CLI_SCHEMAS.WORKTREE_CHECK,
    status,
    undeclaredModified: res.undeclaredModified,
  }));

  if (pass) return EXIT_CODES.PASS;
  if (status === 'no_answer') return EXIT_CODES.NO_ANSWER;
  return EXIT_CODES.FAIL;
}

export async function runCli(argv, opts = {}) {
  const io = {
    stdout: opts.stdout ?? process.stdout,
    stderr: opts.stderr ?? process.stderr,
  };

  if (!Array.isArray(argv) || argv.length === 0) {
    io.stderr.write(GLOBAL_HELP);
    return EXIT_CODES.USAGE_ERROR;
  }

  const [subcommand, ...rest] = argv;
  if (subcommand === '--help' || subcommand === '-h') {
    io.stdout.write(GLOBAL_HELP);
    return EXIT_CODES.PASS;
  }
  if (subcommand === '--version' || subcommand === '-v') {
    io.stdout.write(`${readPackageVersion()}\n`);
    return EXIT_CODES.PASS;
  }
  if (subcommand === 'redteam') {
    return handleRedteam(rest, io, opts);
  }
  if (subcommand === 'run') {
    return handleRun(rest, io);
  }
  if (subcommand === 'worktree-check') {
    return handleWorktreeCheck(rest, io);
  }

  io.stderr.write(`Unknown command: ${subcommand}\n${GLOBAL_HELP}`);
  return EXIT_CODES.USAGE_ERROR;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
