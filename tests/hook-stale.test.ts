/**
 * The first prompt after a hand edit of a large global lexicon: matched
 * against the previous version (the stale note says so) while a background
 * refresh parses and indexes the new one, instead of parsing and indexing
 * inside the prompt (about 600 ms at 5000 terms, three times the hook's
 * budget). Real store, temp directories only.
 */
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PARSE_CACHE_FILE_NAME, STALE_GLOBAL_MIN_BYTES, loadLexicon, writeLexiconFile } from '../src/core/store.js';
import type { Lexicon } from '../src/core/types.js';
import {
  REFRESH_CACHE_FLAG,
  REFRESH_LOCK_FILE,
  REFRESH_LOCK_STALE_MS,
  STALE_LEXICON_NOTE,
  STALE_SESSION_NOTE,
  claimCacheRefresh,
  refreshHookCaches,
  runHook,
  spawnCacheRefresh,
} from '../src/hooks/user-prompt-submit.js';

/** The hook's background hit counting, awaited before a test's directory is removed. */
const pendingHits = vi.hoisted(() => [] as Promise<unknown>[]);
// The hook imports store.js directly (the barrel pulls zod into every
// prompt), so the mock targets the module it names.
vi.mock('../src/core/store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/store.js')>();
  return {
    ...actual,
    recordHits: (...args: Parameters<typeof actual.recordHits>) => {
      const p = actual.recordHits(...args);
      pendingHits.push(p);
      return p;
    },
    // The hook hits this, not recordHits directly; unwrap it so the write is
    // still awaited before the test's directory is removed.
    recordHitsInBackground: (result: { replacements: { canonical: string }[] }, opts: Parameters<typeof actual.recordHits>[1], onError: (err: unknown) => void) => {
      const canonicals = [...new Set(result.replacements.map((r) => r.canonical))];
      if (canonicals.length === 0) return;
      const p = actual.recordHits(canonicals, opts);
      pendingHits.push(p);
      void p.catch(onError);
    },
  };
});

let tmp: string;
let globalPath: string;
let cwd: string;
const saved: Record<string, string | undefined> = {};

/** A lexicon well past STALE_GLOBAL_MIN_BYTES, with Ashlr.AI (alias Ashler) in it. */
function bigLexicon(): Lexicon {
  const terms = [{ canonical: 'Ashlr.AI', aliases: ['Ashler'] }];
  for (let i = 0; i < 1500; i += 1) terms.push({ canonical: `Filler${i}word`, aliases: [`fillerx${i}y`, `fillerz${i}q`] });
  return { version: 1, terms };
}

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const HOOK_ENTRY = path.join(ROOT, 'src', 'hooks', 'user-prompt-submit.ts');

/** Resolves once the refresh lock is gone, as it is when a refresh process has finished. */
async function lockReleased(timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await fs.stat(lockPath());
    } catch {
      return;
    }
    if (Date.now() > deadline) throw new Error(`the refresh lock was still held after ${timeoutMs} ms`);
    await delay(25);
  }
}

const lockPath = (): string => path.join(path.dirname(globalPath), REFRESH_LOCK_FILE);
const payload = (prompt: string): string => JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd, prompt });
const session = (): string => JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd });
const context = (out: string): string => (out ? (JSON.parse(out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext : '');

/** Hand edit: a new term appended to the YAML, as an editor would. */
async function appendTerm(yaml: string): Promise<void> {
  await fs.appendFile(globalPath, yaml);
}

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-hook-stale-')));
  globalPath = path.join(tmp, 'config', 'lexicon.yaml');
  cwd = path.join(tmp, 'repo');
  await fs.mkdir(path.join(cwd, '.git'), { recursive: true });
  for (const key of ['LEXICON_PATH', 'LEXICON_QUEUE_CORRECTIONS', 'LEXICON_TRUST_ALL']) saved[key] = process.env[key];
  process.env.LEXICON_PATH = globalPath;
  process.env.LEXICON_QUEUE_CORRECTIONS = '0';
  delete process.env.LEXICON_TRUST_ALL;
  await writeLexiconFile({ path: globalPath, scope: 'global', lexicon: bigLexicon(), exists: false });
  expect((await fs.stat(globalPath)).size).toBeGreaterThan(STALE_GLOBAL_MIN_BYTES);
  // A first prompt builds the index cache, as a warm hook has.
  expect(context(await runHook(payload('ask Ashler')))).toContain('"Ashler" -> "Ashlr.AI"');
});

afterEach(async () => {
  await Promise.all(pendingHits.splice(0));
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('a changed large global lexicon is served stale while a background refresh runs', () => {
  // Catches: the first prompt after a hand edit parsed and indexed the whole lexicon inside the prompt.
  it('matches the previous version with the stale note, starts one refresh, and the next prompt sees the edit', async () => {
    await appendTerm('  - canonical: Qwertyon\n    aliases: [kwertyon]\n');
    const startRefresh = vi.fn(async () => undefined);
    const ctx = context(await runHook(payload('ask Ashler about kwertyon'), { startRefresh }));
    expect(ctx).toContain('"Ashler" -> "Ashlr.AI"');
    expect(ctx).not.toContain('Qwertyon');
    expect(ctx).toContain(STALE_LEXICON_NOTE);
    expect(startRefresh).toHaveBeenCalledTimes(1);
    expect(startRefresh).toHaveBeenCalledWith(cwd);
    await expect(fs.stat(lockPath())).resolves.toBeDefined();

    // A second prompt while the refresh runs: still stale, no second refresh.
    expect(context(await runHook(payload('ask Ashler'), { startRefresh }))).toContain(STALE_LEXICON_NOTE);
    expect(startRefresh).toHaveBeenCalledTimes(1);

    await refreshHookCaches(cwd);
    await expect(fs.stat(lockPath())).rejects.toThrow();
    const after = context(await runHook(payload('ask Ashler about kwertyon'), { startRefresh }));
    expect(after).toContain('"kwertyon" -> "Qwertyon"');
    expect(after).not.toContain(STALE_LEXICON_NOTE);
    expect(startRefresh).toHaveBeenCalledTimes(1);
  });

  it('parses at once without a refresher (library callers), as before', async () => {
    await appendTerm('  - canonical: Qwertyon\n    aliases: [kwertyon]\n');
    const ctx = context(await runHook(payload('ask kwertyon')));
    expect(ctx).toContain('"kwertyon" -> "Qwertyon"');
    expect(ctx).not.toContain(STALE_LEXICON_NOTE);
  });

  it('parses at once when a refresh lock is older than REFRESH_LOCK_STALE_MS, and removes it', async () => {
    await appendTerm('  - canonical: Qwertyon\n    aliases: [kwertyon]\n');
    await fs.writeFile(lockPath(), '{}\n');
    const old = new Date(Date.now() - REFRESH_LOCK_STALE_MS - 1000);
    await fs.utimes(lockPath(), old, old);
    const startRefresh = vi.fn(async () => undefined);
    expect(context(await runHook(payload('ask kwertyon'), { startRefresh }))).toContain('"kwertyon" -> "Qwertyon"');
    expect(startRefresh).not.toHaveBeenCalled();
    await expect(fs.stat(lockPath())).rejects.toThrow();
  });

  it('parses at once and releases the lock when the refresh cannot start', async () => {
    await appendTerm('  - canonical: Qwertyon\n    aliases: [kwertyon]\n');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const startRefresh = vi.fn(async () => {
        throw new Error('spawn EACCES');
      });
      expect(context(await runHook(payload('ask kwertyon'), { startRefresh }))).toContain('"kwertyon" -> "Qwertyon"');
      expect(String(stderr.mock.calls.at(-1)?.[0])).toContain('[lexicon hook] could not start the cache refresh: spawn EACCES');
    } finally {
      stderr.mockRestore();
    }
    await expect(fs.stat(lockPath())).rejects.toThrow();
  });

  // Catches: the first prompt after an edit that broke the file said only that the previous version was in use.
  it('says at once that an edit looks broken, and reports the failure once the refresh has recorded it', async () => {
    await appendTerm('  - canonical: ""\n');
    const lines = (await fs.readFile(globalPath, 'utf8')).split('\n').length - 1;
    const startRefresh = vi.fn(async () => undefined);
    const first = context(await runHook(payload('ask Ashler'), { startRefresh }));
    expect(first).toContain('"Ashler" -> "Ashlr.AI"');
    expect(first).toContain(`the last edit to the lexicon file looks broken (the term at line ${lines}: canonical: must not be empty)`);
    expect(first).toContain('lexicon edit');
    expect(first).not.toContain(STALE_LEXICON_NOTE);
    expect(startRefresh).toHaveBeenCalledTimes(1);
    // SessionStart in the same state says the same, in place of its stale note.
    const sessionCtx = context(await runHook(session(), { startRefresh }));
    expect(sessionCtx).toContain('looks broken (the term at line');
    expect(sessionCtx).not.toContain(STALE_SESSION_NOTE);
    expect(sessionCtx.length).toBeLessThanOrEqual(4000);
    await refreshHookCaches(cwd);
    const ctx = context(await runHook(payload('ask Ashler'), { startRefresh }));
    expect(ctx).toContain('Lexicon is installed but is correcting nothing');
    expect(startRefresh).toHaveBeenCalledTimes(1);
  });

  // Catches: SessionStart parsed the changed file inline (about 450 ms at 5000 terms) while UserPromptSubmit was served stale.
  it('SessionStart after a hand edit lists the previous version with its note and starts one refresh', async () => {
    await appendTerm('  - canonical: Qwertyon\n    aliases: [kwertyon]\n');
    const startRefresh = vi.fn(async () => undefined);
    const ctx = context(await runHook(session(), { startRefresh }));
    expect(ctx).toContain('Ashlr.AI');
    expect(ctx).not.toContain('Qwertyon');
    expect(ctx).toContain(STALE_SESSION_NOTE);
    expect(ctx.length).toBeLessThanOrEqual(4000);
    expect(startRefresh).toHaveBeenCalledTimes(1);
    expect(startRefresh).toHaveBeenCalledWith(cwd);
    // A prompt while that refresh runs does not start a second one.
    expect(context(await runHook(payload('ask Ashler'), { startRefresh }))).toContain(STALE_LEXICON_NOTE);
    expect(startRefresh).toHaveBeenCalledTimes(1);
    await refreshHookCaches(cwd);
    const after = context(await runHook(session(), { startRefresh }));
    expect(after).not.toContain(STALE_SESSION_NOTE);
    expect(startRefresh).toHaveBeenCalledTimes(1);
  });

  it('SessionStart without a refresher parses at once, as before', async () => {
    await appendTerm('  - canonical: Aaaqwertyon\n    aliases: [kwertyon]\n');
    const ctx = context(await runHook(session()));
    expect(ctx).toContain('Aaaqwertyon');
    expect(ctx).not.toContain(STALE_SESSION_NOTE);
  });

  it('a broken YAML edit is named by line, even on a prompt that needs no correction', async () => {
    await appendTerm('  - canonical: Qwertyon\n    aliases: [kwertyon, kwerty\n');
    const startRefresh = vi.fn(async () => undefined);
    const ctx = context(await runHook(payload('nothing to fix here'), { startRefresh }));
    expect(ctx).toMatch(/looks broken \(line \d+: [^)]*\]/);
  });

  it('a valid edit gets the plain stale note, no broken-edit line', async () => {
    await appendTerm('  - canonical: Qwertyon\n    aliases: [kwertyon]\n');
    const ctx = context(await runHook(payload('ask Ashler'), { startRefresh: vi.fn(async () => undefined) }));
    expect(ctx).toContain(STALE_LEXICON_NOTE);
    expect(ctx).not.toContain('looks broken');
  });

  it('never serves a small lexicon stale', async () => {
    await writeLexiconFile({ path: globalPath, scope: 'global', lexicon: { version: 1, terms: [{ canonical: 'Ashlr.AI', aliases: ['Ashler'] }, ...bigLexicon().terms.slice(1, 300)] }, exists: true });
    expect((await fs.stat(globalPath)).size).toBeLessThan(STALE_GLOBAL_MIN_BYTES);
    await runHook(payload('ask Ashler'));
    await appendTerm('  - canonical: Qwertyon\n    aliases: [kwertyon]\n');
    const startRefresh = vi.fn(async () => undefined);
    expect(context(await runHook(payload('ask kwertyon'), { startRefresh }))).toContain('"kwertyon" -> "Qwertyon"');
    expect(startRefresh).not.toHaveBeenCalled();
  });

  it('loadLexicon with staleGlobal flags the previous parse and writes nothing', async () => {
    const cache = path.join(path.dirname(globalPath), PARSE_CACHE_FILE_NAME);
    const before = await fs.readFile(cache, 'utf8');
    await appendTerm('  - canonical: Qwertyon\n    aliases: [kwertyon]\n');
    const stale = await loadLexicon({ cwd, staleGlobal: true });
    expect(stale.globalStale).toBe(true);
    expect(stale.merged.terms.some((t) => t.canonical === 'Qwertyon')).toBe(false);
    expect(await fs.readFile(cache, 'utf8')).toBe(before);
    const fresh = await loadLexicon({ cwd });
    expect(fresh.globalStale).toBeUndefined();
    expect(fresh.merged.terms.some((t) => t.canonical === 'Qwertyon')).toBe(true);
  });

  // The tests above stand in for the refresh with a stub; these run the process a prompt really starts.
  it('the detached refresh a prompt starts does not hold the prompt, and the next prompt sees the edit', async () => {
    await appendTerm('  - canonical: Qwertyon\n    aliases: [kwertyon]\n');
    // The loader flags a source run carries (the built hook is plain JS and has none).
    const execArgv = process.execArgv;
    process.execArgv = ['--import', 'tsx'];
    const started: Promise<void>[] = [];
    const startRefresh = vi.fn((dir: string) => {
      const p = spawnCacheRefresh(dir);
      started.push(p);
      return p;
    });
    try {
      const ctx = context(await runHook(payload('ask Ashler about kwertyon'), { startRefresh }));
      expect(ctx).toContain('"Ashler" -> "Ashlr.AI"');
      expect(ctx).toContain(STALE_LEXICON_NOTE);
      expect(startRefresh).toHaveBeenCalledTimes(1);
      await Promise.all(started);
    } finally {
      process.execArgv = execArgv;
    }
    await lockReleased();
    const after = context(await runHook(payload('ask Ashler about kwertyon'), { startRefresh }));
    expect(after).toContain('"kwertyon" -> "Qwertyon"');
    expect(after).not.toContain(STALE_LEXICON_NOTE);
    expect(startRefresh).toHaveBeenCalledTimes(1);
  });

  it('the refresh process prints nothing and exits 0 even when the edit broke the file, and releases the lock', async () => {
    await appendTerm('  - canonical: ""\n');
    const startRefresh = vi.fn(async () => undefined);
    expect(context(await runHook(payload('ask Ashler'), { startRefresh }))).toContain('looks broken');
    await expect(fs.stat(lockPath())).resolves.toBeDefined();
    const run = spawnSync(process.execPath, ['--import', 'tsx', HOOK_ENTRY, REFRESH_CACHE_FLAG, cwd], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60_000,
    });
    // stdout is the hook's protocol channel; this process has no reader at all.
    expect({ status: run.status, stdout: run.stdout }).toEqual({ status: 0, stdout: '' });
    await expect(fs.stat(lockPath())).rejects.toThrow();
    expect(context(await runHook(payload('ask Ashler'), { startRefresh }))).toContain('Lexicon is installed but is correcting nothing');
    expect(startRefresh).toHaveBeenCalledTimes(1);
  });

  it('claimCacheRefresh: claimed, then running, then unavailable once the lock is old', async () => {
    expect(await claimCacheRefresh(globalPath)).toBe('claimed');
    expect(await claimCacheRefresh(globalPath)).toBe('running');
    expect(await claimCacheRefresh(globalPath, Date.now() + REFRESH_LOCK_STALE_MS + 1000)).toBe('unavailable');
    await expect(fs.stat(lockPath())).rejects.toThrow();
    expect(await claimCacheRefresh(path.join(tmp, 'missing-dir', 'lexicon.yaml'))).toBe('unavailable');
  });
});
