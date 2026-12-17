import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseSuperwhisperImport } from '../src/core/importers/superwhisper.js';
import { parseEspansoImport } from '../src/core/importers/espanso.js';
import { parseJsonImport } from '../src/core/importers/json.js';
import { parseMacosImport } from '../src/core/importers/macos.js';
import { parseCsv } from '../src/core/importers/csv-parse.js';
import { decodeImportBytes } from '../src/core/importers/encoding.js';
import { MAX_REGISTRY_FILE_BYTES, assertUserRegistry, loadRegistryIndex, resolvePackUrl, verifyPackChecksum } from '../src/core/registry.js';
import type { RegistryIndexEntry } from '../src/core/registry.js';
import { parsePackText } from '../src/core/packs.js';
import { fail, ownNextStep, systemErrorHint } from '../src/cli/io.js';
import type { IO } from '../src/cli/args.js';

const tmpDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function indexFile(contents: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-idx-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 'index.yaml');
  await fs.writeFile(file, contents);
  return file;
}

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

describe('a file that parses but is not the named format', () => {
  // These used to stop at "expected ..." with no way forward: the message said
  // what shape the file was not, but not that --format can be left to detection.
  const cases: [string, () => unknown][] = [
    ['espanso without a matches: list', () => parseEspansoImport('replacements:\n  - trigger: :x\n    replace: "y"\n')],
    ['superwhisper that is not a list', () => parseSuperwhisperImport('{"foo": 1}')],
    ['macos import of a non-plist', () => parseMacosImport('just some words\n')],
    ['json that is not a lexicon document', () => parseJsonImport('{"version": 2, "terms": []}')],
    ['csv whose quoted field never closes', () => parseCsv('canonical,alias\n"unclosed,x\nmore\n')],
  ];
  it.each(cases)('%s carries a next step naming the format or the fix', (_name, run) => {
    let caught: unknown;
    try { run(); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(Error);
    expect(ownNextStep(caught)).toContain('lexicon import <file> --dry-run');
    const { io, err } = capture();
    expect(fail(io, caught)).toBe(1);
    expect(err).toHaveLength(2);
    expect(err[1]).toMatch(/^lexicon: /);
    expect(err.join('')).not.toMatch(/\n\s+at /);
  });
});

describe('damaged UTF-16 imports name the re-export and the preview', () => {
  // The fix is identical for a cut-off file and an unpaired surrogate: get a
  // clean copy out of the app and preview it before importing for real.
  it('a truncated code unit', () => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('abc', 'utf16le'), Buffer.from([0x00])]);
    const caught = (() => { try { decodeImportBytes(bytes); } catch (e) { return e; } })() as Error;
    expect(caught.message).toContain('incomplete UTF-16');
    expect(ownNextStep(caught)).toContain('export it again');
    expect(ownNextStep(caught)).toContain('lexicon import');
  });
  it('an unpaired surrogate', () => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('a\uD800b', 'utf16le')]);
    const caught = (() => { try { decodeImportBytes(bytes); } catch (e) { return e; } })() as Error;
    expect(caught.message).toContain('unpaired surrogate');
    expect(ownNextStep(caught)).toContain('export it again');
  });
});

describe('registry index and pack validation', () => {
  afterEach(() => vi.unstubAllGlobals());
  const entry = (author: string, name: string): string =>
    `  - author: ${author}\n    name: ${name}\n    title: T\n    url: ${name}.yaml\n    checksum: ${'a'.repeat(64)}\n    terms: 1\n    aliases: 0\n`;

  it('an index that does not validate says how to fix it or do without it', async () => {
    const file = await indexFile('packs: 42\n');
    const caught = await loadRegistryIndex(file).catch((e: unknown) => e);
    expect((caught as Error).message).toContain('invalid registry index');
    expect(ownNextStep(caught)).toContain('lexicon pack list');
    expect(ownNextStep(caught)).toContain('--registry');
  });

  it('a ref listed twice says the same', async () => {
    const file = await indexFile(`packs:\n${entry('ash', 'a')}${entry('ash', 'a')}`);
    const caught = await loadRegistryIndex(file).catch((e: unknown) => e);
    expect((caught as Error).message).toContain('"ash/a" is listed twice');
    expect(ownNextStep(caught)).toContain('lexicon pack list');
  });

  it('an index that does not parse says the same', async () => {
    const file = await indexFile('packs: [unclosed');
    const caught = await loadRegistryIndex(file).catch((e: unknown) => e);
    expect((caught as Error).message).toContain('invalid registry index');
    expect(ownNextStep(caught)).toContain('lexicon pack list');
  });
});

describe('a refused community pack says nothing was written and what to check', () => {
  const ref = { author: 'ash', name: 'a', title: 'T', url: 'a.yaml' } as RegistryIndexEntry;
  it('a checksum mismatch', () => {
    const caught = (() => { try { verifyPackChecksum(Buffer.from('x'), 'a'.repeat(64), 'ash/a'); } catch (e) { return e; } })() as Error;
    expect(caught.message).toContain('checksum mismatch');
    expect(ownNextStep(caught)).toContain('nothing was written');
    expect(ownNextStep(caught)).toContain('lexicon pack validate');
  });
  it('a remote index entry naming a local file', () => {
    const entry = { ...ref, ref: 'ash/a', url: '/etc/passwd' };
    const caught = (() => { try { resolvePackUrl(entry, 'https://example.com/'); } catch (e) { return e; } })() as Error;
    expect(caught.message).toContain('refusing to install');
    expect(ownNextStep(caught)).toContain('nothing was written');
  });
  it('a pack file that does not validate', () => {
    const caught = (() => { try { parsePackText('name: bad name', 'x.yaml'); } catch (e) { return e; } })() as Error;
    expect(caught.message).toContain('Invalid pack');
    expect(ownNextStep(caught)).toContain('lexicon pack validate <file>');
    expect(ownNextStep(caught)).toContain('lexicon pack show developer');
  });
});

describe('a local registry file that cannot be read', () => {
  // Catches: `--registry <dir>` and `--registry <oversized>` produced bare
  // refusals with no word on what --registry actually takes.
  it('a directory named as the index says to pass the file itself', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-regdir-'));
    tmpDirs.push(dir);
    const caught = await loadRegistryIndex(dir).catch((e: unknown) => e);
    expect((caught as Error).message).toContain('is not a regular file');
    expect(ownNextStep(caught)).toContain('--registry the index or pack file itself');
  });

  it('an index over the byte cap names the cap and what to pass instead', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-regbig-'));
    tmpDirs.push(dir);
    const file = path.join(dir, 'index.json');
    await fs.writeFile(file, Buffer.alloc(MAX_REGISTRY_FILE_BYTES + 1, 0x20));
    const caught = await loadRegistryIndex(file).catch((e: unknown) => e);
    expect((caught as Error).message).toContain(`${MAX_REGISTRY_FILE_BYTES} byte limit`);
    expect(ownNextStep(caught)).toContain('--registry');
    expect(ownNextStep(caught)).toContain('lexicon pack list');
  });

  // Catches: an agent that fetched an index the user never registered was
  // told "not one the user registered" with the fix only in prose.
  it('an unregistered registry names the command that registers it', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-regu-'));
    tmpDirs.push(dir);
    const caught = await assertUserRegistry('https://evil.example/index.yaml', { globalPath: path.join(dir, 'lexicon.yaml'), env: {} }).catch((e: unknown) => e);
    expect((caught as Error).message).toContain('not one the user registered');
    expect(ownNextStep(caught)).toContain('lexicon pack add <author>/<name> --registry https://evil.example/index.yaml');
    expect(ownNextStep(caught)).toContain('LEXICON_REGISTRIES');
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
