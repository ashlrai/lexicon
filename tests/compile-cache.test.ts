/**
 * Node's compile cache for the hook and the CLI (src/util/compile-cache.ts).
 * Catches: the cache landing anywhere but beside the user's own lexicon, a
 * read command creating the config directory on a fresh machine, and a Node
 * without the API (or a failing one) breaking the run. No timings.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPILE_CACHE_DIR_NAME, enableCompileCache } from '../src/util/compile-cache.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FROM_DIST = process.env.LEXICON_E2E_DIST === '1';
const CLI = FROM_DIST ? path.join(ROOT, 'dist/cli/index.js') : path.join(ROOT, 'src/cli/index.ts');
const HAS_API = typeof (nodeModule as { enableCompileCache?: unknown }).enableCompileCache === 'function';

type WithCache = { enableCompileCache?: (dir?: string) => unknown };
const dirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lexicon-compile-cache-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Replace Node's function for one test, so the vitest worker's own cache is never touched. */
function stubEnable(impl: (dir?: string) => unknown): ReturnType<typeof vi.fn> {
  const target = nodeModule as WithCache;
  const original = target.enableCompileCache;
  const spy = vi.fn(impl);
  target.enableCompileCache = spy;
  restores.push(() => {
    target.enableCompileCache = original;
  });
  return spy;
}
const restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

describe('enableCompileCache', () => {
  it('puts the cache beside the global lexicon, creating nothing itself', () => {
    const home = scratch();
    vi.stubEnv('LEXICON_PATH', path.join(home, 'cfg', 'lexicon.yaml'));
    const spy = stubEnable(() => undefined);
    enableCompileCache();
    expect(spy).toHaveBeenCalledExactlyOnceWith(path.join(home, 'cfg', COMPILE_CACHE_DIR_NAME));
  });

  it('follows XDG_CONFIG_HOME when LEXICON_PATH is unset', () => {
    const home = scratch();
    vi.stubEnv('LEXICON_PATH', '');
    vi.stubEnv('XDG_CONFIG_HOME', home);
    const spy = stubEnable(() => undefined);
    enableCompileCache();
    expect(spy).toHaveBeenCalledExactlyOnceWith(path.join(home, 'lexicon', COMPILE_CACHE_DIR_NAME));
  });

  it('with onlyBesideExistingLexiconDir leaves a missing lexicon directory alone', () => {
    const home = scratch();
    vi.stubEnv('LEXICON_PATH', path.join(home, 'cfg', 'lexicon.yaml'));
    const spy = stubEnable(() => undefined);
    enableCompileCache({ onlyBesideExistingLexiconDir: true });
    expect(spy).not.toHaveBeenCalled();
    mkdirSync(path.join(home, 'cfg'));
    enableCompileCache({ onlyBesideExistingLexiconDir: true });
    expect(spy).toHaveBeenCalledExactlyOnceWith(path.join(home, 'cfg', COMPILE_CACHE_DIR_NAME));
  });

  it('is a no-op on a Node without the API, and swallows a failing one', () => {
    vi.stubEnv('LEXICON_PATH', path.join(scratch(), 'lexicon.yaml'));
    const target = nodeModule as WithCache;
    const original = target.enableCompileCache;
    restores.push(() => {
      target.enableCompileCache = original;
    });
    target.enableCompileCache = undefined;
    expect(() => enableCompileCache()).not.toThrow();
    stubEnable(() => {
      throw new Error('EACCES');
    });
    expect(() => enableCompileCache()).not.toThrow();
  });
});

describe('lexicon CLI compile cache', () => {
  function runCli(home: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): { code: number | null; stdout: string; stderr: string } {
    const { NODE_DISABLE_COMPILE_CACHE: _a, NODE_COMPILE_CACHE: _b, LEXICON_PATH: _c, ...base } = process.env;
    const r = spawnSync(process.execPath, [...(/\.js$/.test(CLI) ? [] : ['--import', 'tsx']), CLI, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...base, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_STATE_HOME: path.join(home, '.state'), ...env },
    });
    return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  }
  const seed = (home: string): string => {
    const dir = path.join(home, '.config', 'lexicon');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'lexicon.yaml'), 'version: 1\nterms:\n  - canonical: Ashlr.AI\n    aliases: [Ashler]\n');
    return dir;
  };

  it('a read command on a fresh machine does not create the config directory', () => {
    const home = scratch();
    const r = runCli(home, ['path']);
    expect(r.code).toBe(0);
    expect(existsSync(path.join(home, '.config'))).toBe(false);
  });

  it.runIf(HAS_API)('keeps compiled code beside an existing lexicon, and the cached run prints the same', () => {
    const home = scratch();
    const dir = seed(home);
    const first = runCli(home, ['list']);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain('Ashlr.AI');
    expect(readdirSync(path.join(dir, COMPILE_CACHE_DIR_NAME)).length).toBeGreaterThan(0);
    const second = runCli(home, ['list']);
    expect(second).toEqual(first);
  });

  it('NODE_DISABLE_COMPILE_CACHE=1 turns it off', () => {
    const home = scratch();
    const dir = seed(home);
    const r = runCli(home, ['list'], { NODE_DISABLE_COMPILE_CACHE: '1' });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Ashlr.AI');
    expect(existsSync(path.join(dir, COMPILE_CACHE_DIR_NAME))).toBe(false);
  });

  it('a --dry-run writes no cache: the preview leaves the disk as it found it', () => {
    const home = scratch();
    const dir = seed(home);
    const r = runCli(home, ['add', 'Phantom', 'fantom', '--dry-run']);
    expect(r.code).toBe(0);
    expect(readdirSync(dir)).toEqual(['lexicon.yaml']);
  });

  it('a lone --version never enables it', () => {
    const home = scratch();
    const dir = seed(home);
    expect(runCli(home, ['--version']).code).toBe(0);
    expect(existsSync(path.join(dir, COMPILE_CACHE_DIR_NAME))).toBe(false);
  });
});
