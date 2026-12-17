import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CliRefusal } from '../src/cli/args.js';
import { changedFiles, runTestSelect, selectTests } from '../src/cli/cmd-test-select.js';
import { makeIO } from './helpers.js';

const root = process.cwd();

describe('changed-file test selection', () => {
  it('deduplicates and sorts paths and test commands regardless of input order', () => {
    const paths = ['tests/test-select.test.ts', 'scripts/check-links.mjs', 'tests/test-select.test.ts'];
    const result = selectTests(paths, root);
    expect(result).toEqual(selectTests([...paths].reverse(), root));
    expect(result.full).toBe(false);
    expect(result.commands).toEqual([
      ['node', '--test', 'scripts/check-links.test.mjs'],
      ['npm', 'exec', 'vitest', 'run', '--', 'tests/support-doc.test.ts', 'tests/test-select.test.ts'],
    ]);
  });

  it('falls back for unknown, missing, unsafe, and empty inputs', () => {
    for (const paths of [[], ['unknown.ts'], ['tests/missing.test.ts'], ['tests/../other.test.ts'], ['tests/test-select.test.ts', 'package.json']]) {
      expect(selectTests(paths, root)).toMatchObject({ full: true, tests: [], commands: [['npm', 'test']] });
    }
  });

  it('exposes the same selection through the JSON CLI', () => {
    const output = execFileSync(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'test-select', 'tests/test-select.test.ts', '--json'], { cwd: root, encoding: 'utf8' });
    expect(JSON.parse(output)).toEqual(selectTests(['tests/test-select.test.ts'], root));
  });

  it('includes staged, unstaged, untracked and both sides of renames', () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-select-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    try {
      git('init'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
      writeFileSync(join(dir, 'old'), 'old'); writeFileSync(join(dir, 'modified'), 'before');
      git('add', '.'); git('commit', '-m', 'initial');
      git('mv', 'old', 'new'); writeFileSync(join(dir, 'modified'), 'after'); writeFileSync(join(dir, 'untracked'), 'new');
      expect(changedFiles(dir).files.sort()).toEqual(['modified', 'new', 'old', 'untracked']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('test-select user-facing behavior', () => {
  const runIn = (cwd: string, paths: string[], json = false) => {
    const io = makeIO();
    runTestSelect(paths, { cwd, json }, io);
    return io.out;
  };

  it('prints the selected commands, one per line, when every file maps to a reviewed test', () => {
    expect(runIn(root, ['scripts/check-links.mjs'], false)).toBe(
      ['Run the selected tests:', 'node --test scripts/check-links.test.mjs', 'npm exec vitest run -- tests/support-doc.test.ts', ''].join('\n'),
    );
  });

  it('says the full suite is needed and names the files that forced it', () => {
    const out = runIn(root, ['tests/test-select.test.ts', 'package.json', 'src/unknown.ts']);
    expect(out).toBe(['Run the full suite:', 'npm test', 'Full suite required for: package.json, src/unknown.ts', ''].join('\n'));
  });

  it('never selects a test for a test path that escapes tests/ or does not exist', () => {
    const out = JSON.parse(runIn(root, ['tests/../package.json', 'tests/nope.test.ts'], true));
    expect(out).toMatchObject({ ok: true, full: true, tests: [], unknown: ['tests/../package.json', 'tests/nope.test.ts'] });
  });

  it('with no paths, lists tests for what changed in the checkout', () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-select-cwd-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    try {
      git('init'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
      writeFileSync(join(dir, 'a'), 'a'); git('add', '.'); git('commit', '-m', 'initial');
      // Clean tree: nothing changed means nothing to select, so run everything.
      expect(JSON.parse(runIn(dir, [], true))).toMatchObject({ full: true, files: [] });
      mkdirSync(join(dir, 'tests'));
      writeFileSync(join(dir, 'tests', 'x.test.ts'), 'x');
      expect(JSON.parse(runIn(dir, [], true))).toMatchObject({ full: false, files: ['tests/x.test.ts'], commands: [['npm', 'exec', 'vitest', 'run', '--', 'tests/x.test.ts']] });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses outside a git repository with a next step that does not need git', () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-select-nogit-'));
    try {
      const err = (() => { try { changedFiles(dir); } catch (e) { return e; } })();
      expect(err).toBeInstanceOf(CliRefusal);
      expect((err as CliRefusal).message).toMatch(/not inside a git repository/);
      expect((err as CliRefusal).nextStep).toContain('lexicon test-select <file...>');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses a repository with no commits, naming the first commit as the fix', () => {
    const dir = mkdtempSync(join(tmpdir(), 'test-select-empty-'));
    try {
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      const err = (() => { try { changedFiles(dir); } catch (e) { return e; } })();
      expect(err).toBeInstanceOf(CliRefusal);
      expect((err as CliRefusal).message).toMatch(/no commits yet/);
      expect((err as CliRefusal).nextStep).toContain('git commit --allow-empty');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
