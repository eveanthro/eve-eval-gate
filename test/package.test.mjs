// The folder must stand alone: only node: built-ins and relative imports that stay inside it,
// no absolute paths, and the stable API names present.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve, dirname, relative, sep } from 'node:path';
import * as api from '../index.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function filesIn(dir, ext) {
  const full = join(root, dir);
  if (!existsSync(full)) return [];
  return readdirSync(full).filter((f) => f.endsWith(ext)).map((f) => join(full, f));
}

const sources = [
  ...filesIn('bin', '.mjs'),
  ...filesIn('lib', '.mjs'),
  ...filesIn('scripts', '.mjs'),
  ...filesIn('test', '.mjs'),
  join(root, 'index.mjs'),
];

test('every import and re-export is a node: built-in or a relative path inside this folder', () => {
  // matches `import ... from 'x'`, `import 'x'` and `export { ... } from 'x'` / `export * from 'x'`
  const re = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/g;
  let indexSpecs = 0;
  for (const file of sources) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(re)) {
      if (file.endsWith('index.mjs')) indexSpecs += 1;
      const spec = m[1];
      if (spec.startsWith('node:')) continue;
      assert.ok(spec.startsWith('./') || spec.startsWith('../'), `${relative(root, file)} imports ${spec}`);
      const target = resolve(dirname(file), spec);
      assert.ok(target.startsWith(root + sep), `${relative(root, file)} reaches outside the folder: ${spec}`);
    }
    assert.doesNotMatch(text, /\bimport\s*\(/, `${relative(root, file)} uses a dynamic import`);
    assert.doesNotMatch(text, /\brequire\s*\(/, `${relative(root, file)} uses require`);
  }
  assert.equal(indexSpecs, 8, "index.mjs's eight re-exports are scanned too");
});

test('no absolute user paths in shipped files', () => {
  const ciPath = join(root, '.github', 'workflows', 'ci.yml');
  const shipped = [
    ...filesIn('bin', '.mjs'),
    ...filesIn('lib', '.mjs'),
    ...filesIn('scripts', '.mjs'),
    join(root, 'index.mjs'),
    join(root, 'README.md'),
    join(root, 'docs', 'failure-modes.md'),
    join(root, 'package.json'),
    join(root, 'results', 'null-run.json'),
    ...(existsSync(ciPath) ? [ciPath] : []),
  ];
  for (const file of shipped) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /\/home\/|\/Users\/|\b[A-Z]:\\[A-Za-z]/, `${relative(root, file)} holds an absolute path`);
  }
});

test('package.json: npm test is node --test, Node >= 24 (the only version it was run on), no dependencies, MIT licensed', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '0.3.0');
  assert.equal(pkg.bin?.['eve-eval-gate'], './bin/eve-eval-gate.mjs');
  assert.equal(pkg.scripts.test, 'node --test');
  assert.equal(pkg.scripts.redteam, 'node --test test/redteam.test.mjs');
  assert.equal(pkg.exports['./runner'], './lib/runner.mjs');
  assert.equal(pkg.exports['./sandbox'], './lib/sandbox.mjs');
  assert.equal(pkg.exports['./worktree'], './lib/worktree.mjs');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.license, 'MIT');
  // engines claims only what was run: Node 24. Widen it after the suite has passed on an older version.
  assert.match(pkg.engines.node, /^>=\s*24$/);
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
});

test('v0.3.0 release artifacts: CLI binary, GitHub Actions CI workflow, and README badge/CLI docs', () => {
  const cliPath = join(root, 'bin', 'eve-eval-gate.mjs');
  assert.equal(existsSync(cliPath), true, 'bin/eve-eval-gate.mjs must exist');
  assert.notEqual(statSync(cliPath).mode & 0o111, 0, 'bin/eve-eval-gate.mjs must be executable');

  const ciPath = join(root, '.github', 'workflows', 'ci.yml');
  assert.equal(existsSync(ciPath), true, '.github/workflows/ci.yml must exist');
  const ci = readFileSync(ciPath, 'utf8');
  assert.match(ci, /runs-on:\s*ubuntu-latest/);
  assert.match(ci, /node-version:\s*['"]?24['"]?/);
  assert.match(ci, /\bnpm test\b/);
  assert.match(ci, /\bnpm run redteam\b/);
  assert.match(ci, /\bnpm run null-run:check\b/);
  assert.doesNotMatch(ci, /\bnpm (?:install|ci)\b/, 'zero-dependency repo must not run npm install/ci');

  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  assert.match(readme, /actions\/workflows\/ci\.yml\/badge\.svg/);
  assert.match(readme, /eve-eval-gate\s+redteam|eve-eval-gate\.mjs\s+redteam/);
  assert.match(readme, /eve-eval-gate(?:\.mjs)?\s+run\s+--timeout/);
  assert.match(readme, /eve-eval-gate(?:\.mjs)?\s+worktree-check\s+--declared/);
});

test('stable API names are exported', () => {
  for (const name of [
    'createEProcess', 'runEProcess', 'checkAlpha', 'checkScore',
    'eBH', 'runSequentialEBH',
    'ppiMean', 'classicalMean', 'ppiTunedLambda', 'normalQuantile',
    'evaluatePatch', 'certifyClaims', 'canonicalJSON', 'sha256Hex', 'verifyCertificate', 'VERDICTS',
    'verdictFrom', 'canonicalInputJSON', 'recheckCertificate',
    'createRng', 'deriveSeed',
    'DEFAULT_TIMEOUT_MS', 'DEFAULT_GRACE_MS', 'DEFAULT_MAX_OUTPUT_BYTES', 'RUNNER_STATUS',
    'isProcessAlive', 'isProcessGroupAlive', 'killProcessGroup', 'runProcessGroup', 'enforceRequiredGates',
    'SANDBOX_STATUS', 'resolveBinary', 'probeSandbox', 'runInSandbox',
    'normalizeDeclaredFiles', 'parsePorcelainZ', 'getTrackedChanges', 'checkWorktreeHygiene', 'guardWorktreeRun',
  ]) {
    assert.ok(name in api, `missing export ${name}`);
  }
});
