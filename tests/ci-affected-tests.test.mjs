import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { affectedOutcome, firstFailure, parseFileList, summaryForFailure } from '../scripts/ci-affected-tests.mjs';

test('parseFileList keeps vitest paths and drops the project prefix', () => {
  const files = parseFileList('[unit] tests/matcher.test.ts\n[perf] tests/matcher-perf.test.ts\n\nnot a file\n');
  assert.deepEqual(files, ['tests/matcher.test.ts', 'tests/matcher-perf.test.ts']);
});

test('firstFailure reads location and falls back to the stack line', () => {
  const withLocation = firstFailure({
    testResults: [{
      name: '/repo/tests/matcher.test.ts',
      assertionResults: [{
        status: 'failed',
        fullName: 'matcher > hears Ashler',
        title: 'hears Ashler',
        location: { line: 42, column: 3 },
        failureMessages: ['expected Ashlr.AI'],
      }],
    }],
  }, '/repo');
  assert.equal(withLocation.file, 'tests/matcher.test.ts');
  assert.equal(withLocation.line, 42);
  assert.match(summaryForFailure(withLocation), /`tests\/matcher\.test\.ts:42`/);

  const fromStack = firstFailure({
    testResults: [{
      name: '/repo/tests/install.test.ts',
      assertionResults: [{
        status: 'passed',
        title: 'ok',
        failureMessages: [],
      }, {
        status: 'failed',
        title: 'installs',
        failureMessages: ['Error: no\n    at run (tests/install.test.ts:18:5)'],
      }],
    }],
  }, '/repo');
  assert.equal(fromStack.file, 'tests/install.test.ts');
  assert.equal(fromStack.line, 18);
  assert.equal(fromStack.title, 'installs');
});

test('affectedOutcome handles empty, passing, failing and collect-error runs in one vitest pass', () => {
  assert.deepEqual(affectedOutcome(0, { success: true, testResults: [] }), {
    ok: true, filesRun: 0, message: 'No affected test files.',
  });
  assert.deepEqual(affectedOutcome(0, { success: true, testResults: [{ name: 'a.test.ts' }] }), {
    ok: true, filesRun: 1, message: 'Affected tests passed (1 file).',
  });
  assert.deepEqual(affectedOutcome(0, { success: true, testResults: [{ name: 'a.test.ts' }, { name: 'b.test.ts' }] }), {
    ok: true, filesRun: 2, message: 'Affected tests passed (2 files).',
  });
  const failed = affectedOutcome(1, {
    success: false,
    testResults: [{
      name: 'tests/matcher.test.ts',
      assertionResults: [{ status: 'failed', title: 'matches', location: { line: 9 }, failureMessages: ['nope'] }],
    }],
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.failure?.file, 'tests/matcher.test.ts');
  assert.equal(failed.failure?.line, 9);
  assert.deepEqual(affectedOutcome(1, null), { ok: false, filesRun: 0, failure: null });

  const source = readFileSync(new URL('../scripts/ci-affected-tests.mjs', import.meta.url), 'utf8');
  assert.match(source, /'--changed',\s*base,\s*'--passWithNoTests'/);
  assert.doesNotMatch(source, /runVitest\(\['list'/);
});
