import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { evaluateOsGate } from '../scripts/ci-os-gate.mjs';
import { verifyDigest, verifyIntegrity } from '../scripts/ci-install-smoke.mjs';
import { invokedDirectly } from '../scripts/invoked-directly.mjs';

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

test('a script is invoked directly only when it is the entry Node was started with', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lexicon-entry-'));
  const script = join(dir, 'script.mjs');
  const other = join(dir, 'other.mjs');
  writeFileSync(script, '');
  writeFileSync(other, '');
  const url = pathToFileURL(script).href;
  assert.equal(invokedDirectly(url, script), true);
  assert.equal(invokedDirectly(url, other), false);
  assert.equal(invokedDirectly(url, undefined), false);
  assert.equal(invokedDirectly(url, join(dir, 'missing.mjs')), false);
  // Imported by a test runner, never the entry.
  assert.equal(invokedDirectly(url), false);
  if (process.platform !== 'win32') {
    const link = join(dir, 'link.mjs');
    symlinkSync(script, link);
    assert.equal(invokedDirectly(url, link), true);
  }
});
