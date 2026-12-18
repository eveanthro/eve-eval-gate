// eve-eval-gate: stable API, re-exported from the modules in lib/.
// Importing a single module by relative path (for example lib/gate.mjs) works the same way.
export { DEFAULT_ALPHA, DEFAULT_C, BETS, DIRECTIONS, checkAlpha, checkScore, createEProcess, runEProcess } from './lib/eprocess.mjs';
export { eBH, runSequentialEBH, SEQUENTIAL_GUARANTEE, STOP_RULES } from './lib/ebh.mjs';
export { normalQuantile, classicalMean, ppiMean, ppiTunedLambda } from './lib/ppi.mjs';
export {
  VERDICTS, CERTIFICATE_SCHEMA, GATE_GUARANTEES, evaluatePatch, certifyClaims, verdictFrom,
  canonicalJSON, canonicalInputJSON, sha256Hex, verifyCertificate, recheckCertificate,
} from './lib/gate.mjs';
export { createRng, rngFromState, deriveSeed, hashString } from './lib/rng.mjs';
export {
  DEFAULT_TIMEOUT_MS, DEFAULT_GRACE_MS, DEFAULT_MAX_OUTPUT_BYTES, RUNNER_STATUS,
  isProcessAlive, isProcessGroupAlive, killProcessGroup, runProcessGroup, enforceRequiredGates,
} from './lib/runner.mjs';
export { SANDBOX_STATUS, resolveBinary, probeSandbox, runInSandbox } from './lib/sandbox.mjs';
export {
  normalizeDeclaredFiles, parsePorcelainZ, getTrackedChanges, checkWorktreeHygiene, guardWorktreeRun,
} from './lib/worktree.mjs';
