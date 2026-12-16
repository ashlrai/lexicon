import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { evaluateOsGate } from '../scripts/ci-os-gate.mjs';
import { verifyDigest, verifyIntegrity } from '../scripts/ci-install-smoke.mjs';

const workflowsDir = new URL('../.github/workflows/', import.meta.url);
const readWorkflow = (name) => readFileSync(new URL(name, workflowsDir), 'utf8');

test('a path skip passes and a failure or cancellation does not', () => {
  assert.deepEqual(evaluateOsGate({
    classify: 'success',
    flag: 'false',
    event: 'pull_request',
    jobs: { checks: 'skipped', smoke: 'skipped' },
    optionalWhenMeasuring: ['checks'],
  }), []);
  assert.deepEqual(evaluateOsGate({
    classify: 'success',
    flag: 'true',
    event: 'pull_request',
    jobs: { checks: 'failure', smoke: 'success' },
    optionalWhenMeasuring: ['checks'],
  }), ['checks=failure']);
  assert.deepEqual(evaluateOsGate({
    classify: 'success',
    flag: 'true',
    event: 'pull_request',
    jobs: { checks: 'cancelled', smoke: 'success' },
    optionalWhenMeasuring: [],
  }), ['checks=cancelled']);
  assert.deepEqual(evaluateOsGate({
    classify: 'success',
    flag: 'true',
    event: 'schedule',
    jobs: { checks: 'skipped', smoke: 'success' },
    optionalWhenMeasuring: ['checks'],
  }), []);
});

test('checksum verification fails closed', () => {
  const bytes = Buffer.from('lexicon');
  const sha1 = createHash('sha1').update(bytes).digest('hex');
  const sha512 = createHash('sha512').update(bytes).digest('base64');
  verifyDigest(bytes, 'sha1', sha1, 'hex');
  verifyIntegrity(bytes, `sha512-${sha512}`);
  assert.throws(() => verifyIntegrity(bytes, ''), /checksum missing/);
  assert.throws(() => verifyIntegrity(bytes, 'sha512-AAAA'), /checksum mismatch/);
  assert.throws(() => verifyDigest(bytes, 'sha1', '', 'hex'), /checksum missing/);
});

test('CI workflows avoid redundant jobs, duplicated steps and stale cache keys while keeping every gate', () => {
  const ci = readWorkflow('ci.yml');
  // Required jobs for CI Gate, release-recovery.mjs, and per-OS gate reporting stay intact.
  for (const required of ['CI Gate', 'Typecheck, build, Tier-1 security', 'Secret scan (diff)', 'Secret-shape scan',
    'Gate (linux)', 'Gate (windows)', 'Gate (macos)', 'plan:']) {
    assert.ok(ci.includes(required), `ci.yml missing ${required}`);
  }
  // Redundant classifier and duplicate install-smoke runners stay removed; install smoke runs in test.
  assert.doesNotMatch(ci, /^  (?:classify|install-smoke-(?:linux|windows|macos)):/m);
  assert.match(ci, /node scripts\/ci-install-smoke\.mjs commit/);
  assert.match(ci, /node scripts\/ci-install-smoke\.mjs release/);
  // No duplicated prepare build in npm ci, and no duplicate bench/bench.test.ts after npm test.
  assert.doesNotMatch(ci, /^\s*- run: npm ci\s*$/m);
  assert.doesNotMatch(ci, /npx vitest run bench\/bench\.test\.ts/);
  // Both fast affected tests and full suite reuse dist/ after npm run build.
  assert.equal((ci.match(/LEXICON_E2E_DIST: '1'/g) ?? []).length, 2);
  // Per-OS gates check out only ci-os-gate.mjs instead of cloning the full repo.
  assert.equal((ci.match(/sparse-checkout: scripts\/ci-os-gate\.mjs/g) ?? []).length, 3);

  const macos = readWorkflow('macos-app.yml');
  assert.match(macos, /swiftpm-\$\{\{ runner\.os \}\}-\$\{\{ steps\.swift\.outputs\.version \}\}-/);
  assert.match(macos, /Sources\/\*\*\/\*\.swift/);
  assert.doesNotMatch(macos, /run: swift build -c release/);

  const windows = readWorkflow('windows-app.yml');
  assert.match(windows, /Directory\.Build\.props/);
  assert.match(windows, /dotnet test LexiconBar\.sln -c Release --no-build --nologo/);

  const pages = readWorkflow('pages.yml');
  assert.match(pages, /npm ci --ignore-scripts/);
  const release = readWorkflow('release.yml');
  assert.match(release, /npm ci --ignore-scripts/);

  // Every third-party action across all workflows remains pinned to a 40-hex commit SHA.
  for (const file of readdirSync(workflowsDir).filter((name) => name.endsWith('.yml'))) {
    const content = readWorkflow(file);
    for (const match of content.matchAll(/uses:\s*([^\s#]+)/g)) {
      assert.match(match[1], /@[0-9a-f]{40}$/, `${file}: unpinned action ${match[1]}`);
    }
  }
});
