import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseMacosImport } from '../src/core/importers/macos.js';
import { parseCsv } from '../src/core/importers/csv-parse.js';
import { decodeImportBytes } from '../src/core/importers/encoding.js';
import { parsePackText } from '../src/core/packs.js';
import { checkClipboardBackend, detectClipboardBackend } from '../src/daemon/clipboard-backends.js';
import { changedFiles } from '../src/cli/cmd-test-select.js';
import { parseSuperwhisperImport } from '../src/core/importers/superwhisper.js';
import { parseEspansoImport } from '../src/core/importers/espanso.js';
import { parseJsonImport } from '../src/core/importers/json.js';
import { loadRegistryIndex } from '../src/core/registry.js';
import { fail, ownNextStep, systemErrorHint } from '../src/cli/io.js';
import type { IO } from '../src/cli/args.js';

function capture(): { io: IO; err: string[] } {
  const err: string[] = [];
  return { io: { stdout: () => undefined, stderr: (s: string) => err.push(s) } as IO, err };
}

describe('unparseable import files say how to fix them', () => {
  const cases: [string, () => unknown][] = [
    ['superwhisper', () => parseSuperwhisperImport('{bad')],
    ['espanso', () => parseEspansoImport('matches: [unclosed')],
    ['json', () => parseJsonImport('{"a": [')],
  ];
  it.each(cases)('%s carries a next step with the exact command', (_name, run) => {
    let caught: unknown;
    try { run(); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(Error);
    expect(ownNextStep(caught)).toContain('lexicon import <file> --dry-run');
    const { io, err } = capture();
    expect(fail(io, caught)).toBe(1);
    expect(err).toHaveLength(2);
    expect(err.join('')).not.toMatch(/\n\s+at /);
  });
});

describe('registry fetch failures', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('a network failure names the check and a local fallback', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('fetch failed')));
    const caught = await loadRegistryIndex('https://example.com/index.json').catch((e: unknown) => e);
    expect((caught as Error).message).toContain('failed');
    expect(ownNextStep(caught)).toContain('--registry ./index.json');
  });
  it('an HTTP error does too', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('no', { status: 404 })));
    const caught = await loadRegistryIndex('https://example.com/index.json').catch((e: unknown) => e);
    expect((caught as Error).message).toContain('HTTP 404');
    expect(ownNextStep(caught)).toContain('--registry');
  });
});

describe('system error hints with context', () => {
  it('EACCES on listen is about the port, not a file', () => {
    const e = Object.assign(new Error('listen EACCES'), { code: 'EACCES', syscall: 'listen' });
    expect(systemErrorHint(e)).toContain('--port');
    expect(systemErrorHint(e)).not.toContain('chmod');
  });
  it('EACCES on a file still points at chmod', () => {
    const e = Object.assign(new Error('x'), { code: 'EACCES', syscall: 'open' });
    expect(systemErrorHint(e)).toContain('chmod');
  });
  it('ENOENT mentions creating the folder, not only init', () => {
    expect(systemErrorHint(Object.assign(new Error('x'), { code: 'ENOENT' }))).toContain('mkdir -p');
  });
});

/** What a thrown error prints through the CLI: [message line, next-step line]. */
function printed(run: () => unknown): string[] {
  let caught: unknown;
  try { run(); } catch (e) { caught = e; }
  expect(caught).toBeInstanceOf(Error);
  const { io, err } = capture();
  expect(fail(io, caught)).toBe(1);
  expect(err.join('')).not.toMatch(/\n\s+at /);
  return err;
}

describe('an import file in the wrong format names the command that detects it', () => {
  const cases: [string, string, () => unknown][] = [
    ['superwhisper', 'superwhisper: expected a JSON array', () => parseSuperwhisperImport('{"foo":1}')],
    ['espanso', 'espanso: expected a top-level `matches:` list', () => parseEspansoImport('foo: 1')],
    ['macos', 'macos: expected an Apple Text Replacement plist (XML)', () => parseMacosImport('hello')],
  ];
  it.each(cases)('%s', (_name, message, run) => {
    const [first, second, ...rest] = printed(run);
    expect(rest).toEqual([]);
    expect(first).toContain(message);
    expect(second).toContain('lexicon import <file> --dry-run');
    expect(second).toContain('lexicon import --help');
  });

  it('json: a document that is not a lexicon shows the shape a json import takes', () => {
    const [first, second] = printed(() => parseJsonImport('[1, 2]'));
    expect(first).toContain('Invalid lexicon');
    expect(second).toContain('"canonical": "Ashlr.AI"');
    expect(second).toContain('lexicon import <file> --dry-run');
  });

  it('espanso: YAML the guard refuses reads like any other syntax error', () => {
    const [first, second] = printed(() => parseEspansoImport('matches:\n  - {trigger: "a" "b"}\n'));
    expect(first).toContain('espanso: invalid YAML (');
    expect(second).toContain('lexicon import <file> --dry-run');
  });

  it('csv: an unclosed quote names the line to fix and the preview command', () => {
    const [first, second] = printed(() => parseCsv('canonical,aliases\n"abc,def\n'));
    expect(first).toContain('the quoted field that opens on line 2 never closes');
    expect(second).toContain('fix line 2');
    expect(second).toContain('lexicon import <file> --dry-run');
  });

  it('a UTF-16 file cut short says why and previews the file it was given', () => {
    const [first, second] = printed(() => decodeImportBytes(Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x62]), { path: 'terms.csv' }));
    expect(first).toContain('terms.csv is incomplete UTF-16 text');
    expect(second).toContain('export it again');
    expect(second).toContain('lexicon import terms.csv --dry-run');
  });
});

describe('invalid registry indexes and packs', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const indexFile = (text: string): string => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'lexicon-errmsg-'));
    const file = path.join(dir, 'index.yaml');
    writeFileSync(file, text);
    return file;
  };
  const entry = (name: string): string =>
    `  - { author: example, name: ${name}, title: T, terms: 1, aliases: 0, checksum: ${'a'.repeat(64)}, url: ./${name}.yaml }\n`;

  it.each([
    ['the wrong shape', 'packs: 3\n', 'packs:'],
    ['YAML that does not parse', 'packs: [unclosed\n', 'invalid registry index at'],
    ['a pack listed twice', `packs:\n${entry('cardiology')}${entry('cardiology')}`, '"example/cardiology" is listed twice'],
  ])('an index with %s says what an index holds and where else to look', async (_name, text, message) => {
    const caught = await loadRegistryIndex(indexFile(text)).catch((e: unknown) => e);
    expect((caught as Error).message).toContain('invalid registry index at');
    expect((caught as Error).message).toContain(message);
    expect(ownNextStep(caught)).toContain('--registry');
    expect(ownNextStep(caught)).toContain('lexicon pack list');
  });

  it.each([
    ['missing fields', 'title: x\n', 'name:'],
    ['broken YAML', 'name: [unclosed\n', 'Invalid pack at p.yaml'],
    ['a term listed twice', 'name: p\ntitle: P\nterms:\n  - canonical: Foo\n  - canonical: foo\n', 'is listed twice'],
  ])('a pack with %s names the validate command', (_name, text, message) => {
    dir = '';
    const [first, second] = printed(() => parsePackText(text, 'p.yaml'));
    expect(first).toContain('Invalid pack at p.yaml');
    expect(first).toContain(message);
    expect(second).toContain('lexicon pack validate <file>');
  });
});

describe('clipboard tools that are missing', () => {
  const none = async (): Promise<boolean> => false;
  it('a forced --backend says how to let lexicon pick one', async () => {
    const caught = await checkClipboardBackend('xclip', none).catch((e: unknown) => e);
    expect((caught as Error).message).toBe('--backend xclip: xclip not found on PATH (install it: sudo apt install xclip)');
    expect(ownNextStep(caught)).toContain('drop --backend');
    expect(ownNextStep(caught)).toContain('lexicon daemon --which');
  });
  it.each(['darwin', 'win32', 'linux'] as const)('no tool on %s names the check and the clipboard-free way', async (platform) => {
    const caught = await detectClipboardBackend(platform, {}, none).catch((e: unknown) => e);
    expect((caught as Error).message).toMatch(/not found on PATH|no clipboard tool found/);
    expect(ownNextStep(caught)).toContain('lexicon daemon --which');
    expect(ownNextStep(caught)).toContain('lexicon normalize');
  });
});

describe('test-select outside a git repository', () => {
  it('says so in plain words instead of printing the git failure', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'lexicon-errmsg-nogit-'));
    try {
      const [first, second] = printed(() => changedFiles(dir));
      expect(first).toContain('is not inside a git repository');
      expect(first).not.toContain('Command failed');
      expect(second).toContain('lexicon test-select src/cli/cmd-test-select.ts');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
