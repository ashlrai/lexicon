/**
 * The `lexicon` CLI turns on Node's compile cache (src/util/compile-cache.ts)
 * before it loads commander, zod, yaml and the core, so a short command does
 * not recompile about 1.7 MB of bundled code on every run. Pinned here: the
 * cache goes beside the user's own global lexicon (never a shared temp
 * directory), the CLI never creates the lexicon directory to hold it (that is
 * `lexicon init`'s job) or writes it during a --dry-run, and
 * NODE_DISABLE_COMPILE_CACHE=1 turns it off.
 * No timings: a slow machine must not flake this.
 */
import { spawnSync } from 'node:child_process';
import nodeModule from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { COMPILE_CACHE_DIR_NAME } from '../src/util/compile-cache.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FROM_DIST = process.env.LEXICON_E2E_DIST === '1';
const CLI = FROM_DIST ? path.join(ROOT, 'dist/cli/index.js') : path.join(ROOT, 'src/cli/index.ts');
const SUPPORTED = typeof (nodeModule as { enableCompileCache?: unknown }).enableCompileCache === 'function';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Run `lexicon path` (or `args`) with the global lexicon at `<home>/config/lexicon/lexicon.yaml`. */
function runPath(opts: { createDir: boolean; env?: NodeJS.ProcessEnv; args?: string[] }): { code: number | null; stderr: string; lexiconDir: string } {
  const home = mkdtempSync(path.join(tmpdir(), 'lexicon-cli-cache-'));
  dirs.push(home);
  const lexiconDir = path.join(home, 'config', 'lexicon');
  if (opts.createDir) mkdirSync(lexiconDir, { recursive: true });
  const { NODE_DISABLE_COMPILE_CACHE: _a, NODE_COMPILE_CACHE: _b, ...base } = process.env;
  // Spawned from the repo root so `--import tsx` resolves; --cwd keeps the
  // project lookup inside the scratch home.
  const cli = [CLI, '--cwd', home, ...(opts.args ?? ['path'])];
  const r = spawnSync(process.execPath, FROM_DIST ? cli : ['--import', 'tsx', ...cli], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...base, HOME: home, USERPROFILE: home, LEXICON_PATH: path.join(lexiconDir, 'lexicon.yaml'), ...opts.env },
  });
  return { code: r.status, stderr: [r.error?.message, r.stderr].filter(Boolean).join('\n'), lexiconDir };
}

describe('lexicon CLI compile cache', () => {
  it.runIf(SUPPORTED)('keeps the compile cache beside an existing global lexicon directory', () => {
    const r = runPath({ createDir: true });
    expect(r.code, r.stderr).toBe(0);
    const cache = path.join(r.lexiconDir, COMPILE_CACHE_DIR_NAME);
    expect(existsSync(cache)).toBe(true);
    expect(readdirSync(cache).length).toBeGreaterThan(0);
  });

  it('never creates the global lexicon directory just to hold the cache', () => {
    const r = runPath({ createDir: false });
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(r.lexiconDir)).toBe(false);
  });

  it('a --dry-run writes no cache either', () => {
    const r = runPath({ createDir: true, args: ['add', 'Ashlr.AI', 'Ashler', '--dry-run'] });
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(path.join(r.lexiconDir, COMPILE_CACHE_DIR_NAME))).toBe(false);
  });

  it('NODE_DISABLE_COMPILE_CACHE=1 turns it off', () => {
    const r = runPath({ createDir: true, env: { NODE_DISABLE_COMPILE_CACHE: '1' } });
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(path.join(r.lexiconDir, COMPILE_CACHE_DIR_NAME))).toBe(false);
  });
});
