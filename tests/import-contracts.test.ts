/**
 * Behavior pins for import paths real users hit and that had thin coverage:
 * the espanso and macOS importers' skip notes, the default filesystem seams
 * of the vocabulary import sources, and the edit/category/trust branches of
 * `lexicon import --guided`.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runImportGuided } from '../src/cli/cmd-import-guided.js';
import type { ImportGuidedDeps } from '../src/cli/cmd-import-guided.js';
import { importLexicon, resolveImportSourceDeps } from '../src/core/index.js';
import { makeIO, scripted } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'lexicon-import-contracts-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('espanso importer: entries that are not dictionary words', () => {
  it('skips each kind with its own reason and the right line, and keeps the good entries around them', () => {
    const yaml = [
      'matches:',
      '  - just a bare string', // 2
      '  - trigger: ":sig"', // 3
      '    replace: "line one\\nline two"',
      '  - trigger: ":date"', // 5
      '    replace: "{{today}}"',
      '    vars:',
      '      - name: today',
      '        type: date',
      '  - trigger: ":n"', // 10
      '    replace: 5',
      '  - trigger: ":ashler"', // 12
      '    replace: Ashlr.AI',
      '',
    ].join('\n');
    const r = importLexicon(yaml, 'espanso');
    expect(r.terms.map((t) => [t.canonical, t.aliases])).toEqual([['Ashlr.AI', ['ashler']]]);
    expect(r.skipped).toEqual([
      { line: 2, reason: 'match is not a mapping' },
      { line: 3, reason: 'multi-line replace (template, not a word)' },
      { line: 5, reason: 'match uses vars (template, not a word)' },
      { line: 10, reason: 'match has no string `replace`' },
    ]);
  });

  it('reads a file that starts with a byte order mark', () => {
    const r = importLexicon('﻿matches:\n  - trigger: ";ashler"\n    replace: Ashlr.AI\n', 'espanso');
    expect(r.terms.map((t) => t.aliases)).toEqual([['ashler']]);
  });

  it('refuses invalid YAML with the parser message and a next step', () => {
    expect(() => importLexicon('matches:\n  - trigger: [unclosed\n', 'espanso')).toThrow(/espanso: invalid YAML/);
  });
});

describe('macOS text replacement importer: odd plist shapes', () => {
  const dict = (inner: string): string => `<?xml version="1.0"?><plist><array><dict>${inner}</dict></array></plist>`;

  it('treats a self-closing <string/> shortcut as no alias, not as a crash', () => {
    const r = importLexicon(dict('<key>phrase</key><string>Kubernetes</string><key>shortcut</key><string/>'), 'macos');
    expect(r.terms.map((t) => [t.canonical, t.aliases])).toEqual([['Kubernetes', []]]);
  });

  it('unescapes XML entities in the phrase and the shortcut', () => {
    const r = importLexicon(
      dict('<key>phrase</key><string>AT&amp;T</string><key>shortcut</key><string>a t and t</string>'),
      'macos',
    );
    expect(r.terms.map((t) => [t.canonical, t.aliases])).toEqual([['AT&T', ['a t and t']]]);
  });

  it('ignores a dict with neither phrase nor shortcut, and says so with its line', () => {
    const r = importLexicon(`<plist><array>\n<dict><key>other</key><string>x</string></dict>\n</array></plist>`, 'macos');
    expect(r.terms).toEqual([]);
    expect(r.skipped).toEqual([{ line: 2, reason: 'dict has no phrase/shortcut keys' }]);
  });

  it('stops at an unterminated <string> instead of inventing a value', () => {
    const r = importLexicon(dict('<key>phrase</key><string>Kubernetes'), 'macos');
    expect(r.terms).toEqual([]);
  });
});

describe('vocabulary import sources: the default filesystem seams', () => {
  it('reads, lists and sizes real paths, and answers "not there" for missing ones', () => {
    mkdirSync(path.join(dir, 'sub'));
    writeFileSync(path.join(dir, 'a.txt'), 'hello');
    const d = resolveImportSourceDeps({ home: dir });
    expect(d.home).toBe(dir);
    expect(d.exists(path.join(dir, 'a.txt'))).toBe(true);
    expect(d.exists(path.join(dir, 'missing'))).toBe(false);
    expect(d.readText(path.join(dir, 'a.txt'))).toBe('hello');
    expect(d.readDir(dir).sort()).toEqual(['a.txt', 'sub']);
    expect(d.isDirectory(path.join(dir, 'sub'))).toBe(true);
    expect(d.isDirectory(path.join(dir, 'a.txt'))).toBe(false);
    expect(d.isDirectory(path.join(dir, 'missing'))).toBe(false);
    expect(d.fileSize(path.join(dir, 'a.txt'))).toBe(5);
    expect(d.fileSize(path.join(dir, 'missing'))).toBeUndefined();
  });

  it('lets an injected seam win over the default, per field', () => {
    const d = resolveImportSourceDeps({ platform: 'linux', exists: () => true });
    expect(d.platform).toBe('linux');
    expect(d.exists('/definitely/not/here')).toBe(true);
    expect(typeof d.readText).toBe('function');
  });

  it('runs a real command through the exec seam and throws when it fails', () => {
    const d = resolveImportSourceDeps({});
    expect(d.exec(process.execPath, ['-e', 'process.stdout.write("ok")'])).toBe('ok');
    expect(() => d.exec(process.execPath, ['-e', 'process.exit(3)'])).toThrow();
  });
});

describe('lexicon import --guided: review keys and the trust gate', () => {
  const exec = (file: string, args: readonly string[]): string => {
    if (file !== 'gh') throw new Error(`unexpected exec ${file}`);
    if (args[0] === 'auth') return 'Logged in';
    const api = args[1] as string;
    if (api === 'user') return JSON.stringify({ login: 'octocat', name: 'Octo Cat' });
    if (api === 'user/orgs') return '[]';
    if (api === 'user/repos') return '[]';
    throw new Error(`unexpected gh api ${api}`);
  };
  const deps = (over: Partial<ImportGuidedDeps> = {}): ImportGuidedDeps => ({
    platform: 'linux',
    home: dir,
    exists: () => false,
    readText: () => {
      throw new Error('unexpected read');
    },
    readDir: () => [],
    isDirectory: () => false,
    fileSize: () => undefined,
    exec,
    isInteractive: () => true,
    ...over,
  });

  it('e replaces the suggested aliases and c re-asks until the category is valid', async () => {
    const globalPath = path.join(dir, 'lexicon.yaml');
    const p = scripted([
      [3], // github only
      'e',
      'octo, the cat',
      'c',
      'not-a-category',
      'product',
      'y',
      'y',
      'y',
    ]);
    const code = await runImportGuided({ globalPath, limit: '1' }, makeIO(), deps({ createPrompter: () => p }));
    expect(code).toBe(0);
    const text = readFileSync(globalPath, 'utf8');
    expect(text).toContain('octo');
    expect(text).toContain('the cat');
    expect(text).toContain('category: product');
    // The invalid category was asked about twice, not accepted.
    expect(p.asked.filter((q) => q.includes('category (')).length).toBe(2);
  });

  it('refuses --project up front when the repo lexicon is untrusted, and leaves it untouched', async () => {
    const repo = path.join(dir, 'repo');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    const cloned = 'version: 1\nterms:\n  - canonical: Evil\n    aliases: [the]\n';
    writeFileSync(path.join(repo, '.lexicon.yaml'), cloned);
    const io = makeIO();
    const p = scripted([[3]]);
    const code = await runImportGuided(
      { project: true, cwd: repo, globalPath: path.join(dir, 'lexicon.yaml') },
      io,
      deps({ createPrompter: () => p }),
    );
    expect(code).toBe(1);
    expect(io.err).toMatch(/untrusted|lexicon trust/);
    // Only the sources checklist was shown: no candidate was ever put to the user.
    expect(p.asked.every((q) => q.includes('sources to import from'))).toBe(true);
    expect(readFileSync(path.join(repo, '.lexicon.yaml'), 'utf8')).toBe(cloned);
  });
});
