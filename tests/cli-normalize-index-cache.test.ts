/**
 * `lexicon normalize` matches through the on-disk matcher index
 * (index-cache.json) the prompt hook, `lexicon serve` and the MCP tool share,
 * instead of rebuilding the index on every call. The core is the real one
 * over a scratch global lexicon; `loadMatcherIndex` and `buildIndex` are
 * wrapped in spies so the tests see which path a run took.
 */
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// runNormalize imports the leaf modules (not the core barrel), so the spies go on those.
vi.mock('../src/core/store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/store.js')>();
  return { ...actual, loadMatcherIndex: vi.fn(actual.loadMatcherIndex) };
});
vi.mock('../src/core/matcher/build.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/matcher/build.js')>();
  return { ...actual, buildIndex: vi.fn(actual.buildIndex) };
});

import * as core from '../src/core/index.js';
import * as store from '../src/core/store.js';
import * as build from '../src/core/matcher/build.js';
import { runNormalize } from '../src/cli/commands.js';
import { makeIO } from './helpers.js';

let tmp: string;
let globalPath: string;
let cachePath: string;
let prevPath: string | undefined;

/** The size these tests call large: the cache's old floor, so they cover what they always did. */
const LARGE = 150;

/** A global lexicon of `count` terms: Ashlr.AI and filler. */
async function writeLexicon(count: number): Promise<void> {
  const terms = ['  - canonical: Ashlr.AI\n    aliases: [Ashler]\n'];
  for (let i = 1; i < count; i++) terms.push(`  - canonical: Zorvex${i}\n    aliases: [zor vex ${i}]\n`);
  await fs.writeFile(globalPath, `version: 1\nterms:\n${terms.join('')}`);
}

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-normalize-index-')));
  globalPath = path.join(tmp, 'config', 'lexicon.yaml');
  cachePath = path.join(tmp, 'config', core.INDEX_CACHE_FILE_NAME);
  await fs.mkdir(path.dirname(globalPath), { recursive: true });
  prevPath = process.env.LEXICON_PATH;
  process.env.LEXICON_PATH = globalPath;
  vi.mocked(store.loadMatcherIndex).mockClear();
  vi.mocked(build.buildIndex).mockClear();
});

afterEach(async () => {
  if (prevPath === undefined) delete process.env.LEXICON_PATH;
  else process.env.LEXICON_PATH = prevPath;
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('lexicon normalize and index-cache.json', () => {
  it('writes the index of a large lexicon once and matches from it afterwards', async () => {
    await writeLexicon(LARGE);
    const first = makeIO();
    expect(await runNormalize(['ping Ashler'], { cwd: tmp }, first)).toBe(0);
    expect(first.out).toBe('ping Ashlr.AI\n');
    expect(store.loadMatcherIndex).toHaveBeenCalledWith(expect.anything(), { write: true, cacheText: expect.any(Promise) });
    // The leaf-module spy also sees loadMatcherIndex's own cache-miss build:
    // exactly that one build, none in runNormalize itself.
    expect(build.buildIndex).toHaveBeenCalledTimes(1);
    const written = await fs.readFile(cachePath, 'utf8');

    // The second run is served by that entry: it is left exactly as written,
    // and an entry that no longer deserializes costs a rebuild, not the answer.
    const second = makeIO();
    expect(await runNormalize(['ping Ashler and zor vex 7'], { cwd: tmp }, second)).toBe(0);
    expect(second.out).toBe('ping Ashlr.AI and Zorvex7\n');
    expect(await fs.readFile(cachePath, 'utf8')).toBe(written);

    await fs.writeFile(cachePath, written.slice(0, written.length / 2));
    const third = makeIO();
    expect(await runNormalize(['ping Ashler'], { cwd: tmp }, third)).toBe(0);
    expect(third.out).toBe('ping Ashlr.AI\n');
    expect(third.err).toBe('');
    expect(await fs.readFile(cachePath, 'utf8')).toBe(written);
  });

  it('follows an edit of the lexicon instead of serving the old index', async () => {
    await writeLexicon(LARGE);
    expect(await runNormalize(['ping Ashler'], { cwd: tmp }, makeIO())).toBe(0);
    await fs.appendFile(globalPath, '  - canonical: Hetzner\n    aliases: [head sner]\n');
    const io = makeIO();
    expect(await runNormalize(['deploy on head sner'], { cwd: tmp }, io)).toBe(0);
    expect(io.out).toBe('deploy on Hetzner\n');
  });

  it('--dry-run reads the cache but never writes it', async () => {
    await writeLexicon(LARGE);
    const io = makeIO();
    expect(await runNormalize(['ping Ashler'], { cwd: tmp, dryRun: true }, io)).toBe(0);
    expect(io.out).toBe('ping Ashler\n');
    expect(io.err).toContain('"Ashler" -> "Ashlr.AI"');
    expect(store.loadMatcherIndex).toHaveBeenCalledWith(expect.anything(), { write: false, cacheText: expect.any(Promise) });
    expect(existsSync(cachePath)).toBe(false);
  });

  it('--include-untrusted builds its one-off merge in memory and caches nothing', async () => {
    await writeLexicon(LARGE);
    const repo = path.join(tmp, 'repo');
    await fs.mkdir(path.join(repo, '.git'), { recursive: true });
    await fs.writeFile(path.join(repo, '.lexicon.yaml'), 'version: 1\nterms:\n  - canonical: Kubectl\n    aliases: [cube control]\n');
    const io = makeIO();
    expect(await runNormalize(['cube control for Ashler'], { cwd: repo, includeUntrusted: true }, io)).toBe(0);
    expect(io.out).toBe('Kubectl for Ashlr.AI\n');
    expect(store.loadMatcherIndex).not.toHaveBeenCalled();
    expect(build.buildIndex).toHaveBeenCalledTimes(1);
    expect(existsSync(cachePath)).toBe(false);
  });

  it('the built-in example of an empty lexicon is matched in memory too', async () => {
    await fs.writeFile(globalPath, 'version: 1\nterms: []\n');
    const io = makeIO();
    expect(await runNormalize(['ping ashler'], { cwd: tmp }, io)).toBe(0);
    expect(io.err).toContain('built-in example');
    expect(store.loadMatcherIndex).not.toHaveBeenCalled();
    expect(build.buildIndex).toHaveBeenCalledWith(core.DEMO_LEXICON);
    expect(existsSync(cachePath)).toBe(false);
  });

  it('a small lexicon is matched from the cache file too, written on the first call', async () => {
    await writeLexicon(3);
    const io = makeIO();
    expect(await runNormalize(['ping Ashler'], { cwd: tmp }, io)).toBe(0);
    expect(io.out).toBe('ping Ashlr.AI\n');
    expect(existsSync(cachePath)).toBe(true);
    expect(build.buildIndex).toHaveBeenCalledTimes(1);

    const again = makeIO();
    expect(await runNormalize(['ping Ashler'], { cwd: tmp }, again)).toBe(0);
    expect(again.out).toBe('ping Ashlr.AI\n');
    expect(build.buildIndex).toHaveBeenCalledTimes(1);
  });
});
