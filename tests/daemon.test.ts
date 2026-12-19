import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Lexicon, NormalizeResult } from '../src/core/types.js';

vi.mock('../src/core/index.js', async () => {
  // The shared note wording (core/notes.ts) is used as is.
  const notes = await vi.importActual<typeof import('../src/core/notes.js')>('../src/core/notes.js');
  const { sanitizeForDisplayMax } = await vi.importActual<typeof import('../src/core/schema.js')>('../src/core/schema.js');
  const lexicon: Lexicon = { version: 1, terms: [{ canonical: 'Ashlr.AI', aliases: ['Ashler'] }] };
  const normalize = (text: string): NormalizeResult => {
    const output = text.replace(/Ashler/g, 'Ashlr.AI');
    const idx = text.indexOf('Ashler');
    return {
      input: text,
      output,
      changed: output !== text,
      replacements:
        idx === -1
          ? []
          : [{ start: idx, end: idx + 6, original: 'Ashler', replacement: 'Ashlr.AI', canonical: 'Ashlr.AI', reason: 'alias', confidence: 1 }],
    };
  };
  const recordHits = vi.fn(async (_canonicals: string[], _opts?: unknown) => undefined);
  // cli/io.ts (the daemon's shown helper) needs the rest of core as is.
  const actual = await vi.importActual<typeof import('../src/core/index.js')>('../src/core/index.js');
  return {
    ...actual,
    ...notes,
    sanitizeForDisplayMax,
    normalize: vi.fn(normalize),
    diffSummary: vi.fn((r: NormalizeResult) => r.replacements.map((x) => `"${x.original}" -> "${x.replacement}"`).join('\n')),
    loadLexicon: vi.fn(async () => ({ merged: lexicon, global: { path: '/g', scope: 'global', lexicon, exists: true } })),
    recordHits,
    // Route the background helper back through recordHits so the tests below
    // still assert on one call with the distinct canonicals.
    recordHitsInBackground: vi.fn((result: Pick<NormalizeResult, 'replacements'>, opts: unknown, onError: (err: unknown) => void) => {
      const canonicals = [...new Set(result.replacements.map((r) => r.canonical))];
      if (canonicals.length) void recordHits(canonicals, opts).catch(onError);
    }),
    // The files the loop stats to see an edit: a temp file a test can change.
    resolvePaths: vi.fn(() => ({ global: watched.global })),
    getTrustPath: vi.fn(() => watched.trust),
  };
});

// Hoisted with the mock above: the paths it reports, set per test.
const watched = vi.hoisted(() => ({ global: '/nonexistent/lexicon.yaml', trust: '/nonexistent/trust.json' }));

import * as core from '../src/core/index.js';
import { daemonSinks, onStopRequest, runClipboardDaemon, runClipboardOnce, runDaemonCommand } from '../src/daemon/clipboard.js';
import {
  ExecError,
  createClipboardBackend,
  detectClipboardBackend,
  powershellBackend,
} from '../src/daemon/clipboard-backends.js';
import * as backends from '../src/daemon/clipboard-backends.js';
import { nextStepOf } from '../src/util/errors.js';
import type { ClipboardExec } from '../src/daemon/clipboard-backends.js';

interface Harness {
  clipboard: string;
  read: ReturnType<typeof vi.fn<() => Promise<string>>>;
  write: ReturnType<typeof vi.fn<(s: string) => Promise<void>>>;
  out: string[];
  err: string[];
  controller: AbortController;
  done: Promise<unknown>;
}

function start(initial: string, opts: { dryRun?: boolean; quiet?: boolean; mirror?: boolean } = {}): Harness {
  const h: Partial<Harness> & { clipboard: string; out: string[]; err: string[] } = { clipboard: initial, out: [], err: [] };
  h.read = vi.fn(async () => h.clipboard);
  h.write = vi.fn(async (s: string) => {
    // A real clipboard would now hold what we wrote; `mirror:false` simulates a laggy pbpaste.
    if (opts.mirror !== false) h.clipboard = s;
  });
  h.controller = new AbortController();
  h.done = runClipboardDaemon({
    intervalMs: 250,
    dryRun: opts.dryRun ?? false,
    quiet: opts.quiet ?? true,
    read: h.read,
    write: h.write,
    signal: h.controller.signal,
    out: (s) => h.out.push(s),
    err: (s) => h.err.push(s),
    cwd: '/fake/cwd',
  });
  return h as Harness;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('runClipboardDaemon', () => {
  it('corrects a new clipboard value and writes it back once', async () => {
    const h = start('meet Ashler');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.write).toHaveBeenCalledTimes(1);
    expect(h.write).toHaveBeenCalledWith('meet Ashlr.AI');

    // Subsequent polls see our own output (and the original input) and do nothing.
    await vi.advanceTimersByTimeAsync(250 * 3);
    expect(h.write).toHaveBeenCalledTimes(1);
    expect(h.read.mock.calls.length).toBeGreaterThanOrEqual(3);

    h.controller.abort();
    await h.done;
  });

  // Catches: an --interval under 20 ms was raised to 20 without a word.
  it('warns on stderr when the interval is raised to the 20 ms minimum', async () => {
    const err: string[] = [];
    const controller = new AbortController();
    const done = runClipboardDaemon({ intervalMs: 5, read: async () => '', write: async () => undefined, signal: controller.signal, quiet: true, err: (s) => err.push(s) });
    await vi.advanceTimersByTimeAsync(50);
    controller.abort();
    await done;
    expect(err.join('')).toContain('clipboard daemon: --interval 5 is below the 20 ms minimum; polling every 20 ms\n');
  });

  // Catches: with no terms the daemon watched in silence and never said
  // nothing would be corrected.
  it('says once at start when the lexicon has no terms', async () => {
    const empty = { version: 1 as const, terms: [] };
    vi.mocked(core.loadLexicon).mockResolvedValue({ merged: empty, global: { path: '/g', scope: 'global', lexicon: empty, exists: false } });
    try {
      const out: string[] = [];
      const err: string[] = [];
      const controller = new AbortController();
      const done = runClipboardDaemon({ intervalMs: 250, read: async () => 'meet Ashley', write: async () => undefined, signal: controller.signal, out: (s) => out.push(s), err: (s) => err.push(s) });
      await vi.advanceTimersByTimeAsync(250 * 3);
      const notes = err.filter((s) => s.includes('nothing will be corrected'));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatch(/clipboard daemon: nothing will be corrected: the lexicon has no terms yet; run `lexicon setup`, or add one with: lexicon learn <heard> <meant>\n$/);
      controller.abort();
      await done;
    } finally {
      vi.mocked(core.loadLexicon).mockReset();
      vi.mocked(core.loadLexicon).mockImplementation(async () => ({
        merged: { version: 1, terms: [{ canonical: 'Ashlr.AI', aliases: ['Ashler'] }] },
        global: { path: '/g', scope: 'global', lexicon: { version: 1, terms: [{ canonical: 'Ashlr.AI', aliases: ['Ashler'] }] }, exists: true },
      }));
    }
  });

  it('records hits for the corrected canonicals after a write, and keeps polling when that fails', async () => {
    vi.mocked(core.recordHits).mockRejectedValueOnce(new Error('disk full'));
    const h = start('meet Ashler');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.write).toHaveBeenCalledWith('meet Ashlr.AI');
    expect(core.recordHits).toHaveBeenCalledTimes(1);
    expect(core.recordHits).toHaveBeenCalledWith(['Ashlr.AI'], { cwd: '/fake/cwd', loaded: expect.objectContaining({ global: expect.objectContaining({ path: '/g' }) }) });
    expect(h.err.join('')).toContain('recordHits: disk full');

    // The loop is alive: a second correction is written and counted again.
    h.clipboard = 'call Ashler now';
    await vi.advanceTimersByTimeAsync(250);
    expect(h.write).toHaveBeenCalledTimes(2);
    expect(core.recordHits).toHaveBeenCalledTimes(2);
    expect(h.err).toHaveLength(1);

    h.controller.abort();
    await h.done;
  });

  it('a clipboard that keeps failing is reported once, then again when it recovers', async () => {
    const h = start('');
    let failing = true;
    h.read.mockImplementation(async () => {
      if (failing) throw new Error("xclip exited with code 1: Error: Can't open display: (null)");
      return h.clipboard;
    });
    await vi.advanceTimersByTimeAsync(250 * 20);
    expect(h.read.mock.calls.length).toBeGreaterThanOrEqual(20);
    expect(h.err).toHaveLength(1);
    expect(h.err[0]).toMatch(/Can't open display.*retrying every 250ms/);

    failing = false;
    await vi.advanceTimersByTimeAsync(250);
    expect(h.err).toHaveLength(2);
    expect(h.err[1]).toMatch(/working again/);

    h.controller.abort();
    await h.done;
  });

  // Catches: lastSeen was set before the lexicon load, so with a lexicon that would not load the next poll
  // skipped the text, printed "working again" though nothing worked, and the text was never corrected once fixed.
  it('retries the text after a lexicon that would not load, and says working again only once it does', async () => {
    let broken = true;
    vi.mocked(core.loadLexicon).mockImplementation(async () => {
      if (broken) throw new Error('Failed to parse lexicon YAML at /g: bad indentation');
      const lexicon = { version: 1 as const, terms: [{ canonical: 'Ashlr.AI', aliases: ['Ashler'] }] };
      return { merged: lexicon, global: { path: '/g', scope: 'global', lexicon, exists: true } };
    });
    try {
      const h = start('meet Ashler');
      await vi.advanceTimersByTimeAsync(250 * 4);
      expect(h.write).not.toHaveBeenCalled();
      expect(h.err).toHaveLength(1);
      expect(h.err[0]).toContain('bad indentation');
      broken = false;
      await vi.advanceTimersByTimeAsync(250);
      expect(h.write).toHaveBeenCalledWith('meet Ashlr.AI');
      expect(h.err).toHaveLength(2);
      expect(h.err[1]).toMatch(/working again/);
      h.controller.abort();
      await h.done;
    } finally {
      broken = false;
    }
  });

  // Catches: error lines were written as they came, so an escape sequence in a clipboard tool's stderr or a
  // lexicon path (a directory named after one) reached the terminal and could retitle or recolour it.
  it('prints a failure without its control characters', async () => {
    const h = start('');
    h.read.mockImplementation(async () => {
      throw new Error('xclip exited with code 1: \u001b]0;pwned\u0007bad \u001b[31mdisplay');
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(h.err).toHaveLength(1);
    expect(h.err[0]).toContain('xclip exited with code 1: bad display');
    expect(h.err[0]).not.toMatch(/[\u001b\u0007]/);
    h.controller.abort();
    await h.done;
  });

  it('dryRun never records hits', async () => {
    const h = start('meet Ashler', { dryRun: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.write).not.toHaveBeenCalled();
    expect(core.recordHits).not.toHaveBeenCalled();
    h.controller.abort();
    await h.done;
  });

  it('loop guard: the same text read again (laggy clipboard) is not written twice', async () => {
    const h = start('meet Ashler', { mirror: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(250 * 4);
    expect(h.write).toHaveBeenCalledTimes(1);

    // A genuinely new value is processed.
    h.clipboard = 'call Ashler now';
    await vi.advanceTimersByTimeAsync(250);
    expect(h.write).toHaveBeenCalledTimes(2);
    expect(h.write).toHaveBeenLastCalledWith('call Ashlr.AI now');

    h.controller.abort();
    await h.done;
  });

  it('dryRun reports but never writes', async () => {
    const h = start('meet Ashler', { dryRun: true, quiet: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.write).not.toHaveBeenCalled();
    const report = h.out.join('');
    // Catches: the header said only `(dry-run) 1 correction`, not that nothing was written.
    expect(report).toMatch(/\] \(dry-run\) 1 correction; the clipboard was left unchanged\n/);
    expect(report).toContain('"Ashler" -> "Ashlr.AI"');
    expect(report).toMatch(/\[\d\d:\d\d:\d\d\]/);

    h.controller.abort();
    await h.done;
  });

  it('ignores unchanged, letterless and oversized clipboard contents', async () => {
    const h = start('12345 --- 678');
    await vi.advanceTimersByTimeAsync(0);
    expect(core.normalize).not.toHaveBeenCalled();

    h.clipboard = 'Ashler '.repeat(4000); // > 20000 chars
    await vi.advanceTimersByTimeAsync(250);
    expect(core.normalize).not.toHaveBeenCalled();
    expect(h.write).not.toHaveBeenCalled();

    h.clipboard = 'nothing to fix here';
    await vi.advanceTimersByTimeAsync(250);
    expect(core.normalize).toHaveBeenCalledTimes(1);
    expect(h.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    expect(core.normalize).toHaveBeenCalledTimes(1); // unchanged value not re-normalized

    h.controller.abort();
    await h.done;
  });

  // Catches: a tool that handed over an image's bytes (wl-paste with no text on
  // offer) had the decoding "corrected" and written back, so the copied image
  // was replaced by mangled text.
  it('never rewrites binary clipboard content', async () => {
    const png = '\uFFFDPNG\r\n\u001a\n\u0000\u0000Ashler\uFFFD\uFFFD garbage';
    const h = start(png);
    await vi.advanceTimersByTimeAsync(0);
    expect(core.normalize).not.toHaveBeenCalled();
    expect(h.write).not.toHaveBeenCalled();
    h.clipboard = 'meet Ashler\u0000';
    await vi.advanceTimersByTimeAsync(250);
    expect(h.write).not.toHaveBeenCalled();
    h.clipboard = 'meet Ashler';
    await vi.advanceTimersByTimeAsync(250);
    expect(h.write).toHaveBeenCalledWith('meet Ashlr.AI');
    h.controller.abort();
    await h.done;
  });

  // Catches: the guard kept the last corrected input forever, so copying the
  // same dictated text again later (after copying anything else) was never corrected.
  it('corrects the same text again once something else was copied in between', async () => {
    const h = start('meet Ashler');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.write).toHaveBeenCalledTimes(1);
    h.clipboard = 'something else';
    await vi.advanceTimersByTimeAsync(250);
    h.clipboard = 'meet Ashler';
    await vi.advanceTimersByTimeAsync(250);
    expect(h.write).toHaveBeenCalledTimes(2);
    expect(h.write).toHaveBeenLastCalledWith('meet Ashlr.AI');
    h.controller.abort();
    await h.done;
  });

  it('a clipboard tool that puts the original back right after the write is not fought', async () => {
    const h = start('meet Ashler');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.write).toHaveBeenCalledTimes(1);
    // A clipboard manager restores what was there before.
    h.clipboard = 'meet Ashler';
    await vi.advanceTimersByTimeAsync(250 * 4);
    expect(h.write).toHaveBeenCalledTimes(1);
    h.controller.abort();
    await h.done;
  });

  it('reloads the lexicon at most every 5s and stops when the signal aborts', async () => {
    const h = start('a Ashler');
    await vi.advanceTimersByTimeAsync(0);
    expect(core.loadLexicon).toHaveBeenCalledTimes(1);
    for (let i = 1; i <= 10; i += 1) {
      h.clipboard = `v${i} Ashler`;
      await vi.advanceTimersByTimeAsync(250);
    }
    expect(core.loadLexicon).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    h.clipboard = 'late Ashler';
    await vi.advanceTimersByTimeAsync(250);
    expect(core.loadLexicon).toHaveBeenCalledTimes(2);

    h.controller.abort();
    await expect(h.done).resolves.toBe('abort');
    const reads = h.read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.read.mock.calls.length).toBe(reads); // timer cleared
  });

  // Catches: an edit to the lexicon file was seen only by the next 5 s
  // reload, so a term just learned was not used on the next copy.
  it('reloads the lexicon on the next copy after a lexicon file changes', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'lexicon-daemon-reload-'));
    watched.global = join(dir, 'lexicon.yaml');
    watched.trust = join(dir, 'trust.json');
    writeFileSync(watched.global, 'version: 1\nterms: []\n');
    try {
      const h = start('a Ashler');
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => expect(core.loadLexicon).toHaveBeenCalledTimes(1));
      h.clipboard = 'b Ashler';
      await vi.advanceTimersByTimeAsync(250);
      await vi.waitFor(() => expect(h.write).toHaveBeenCalledTimes(2));
      expect(core.loadLexicon).toHaveBeenCalledTimes(1);
      writeFileSync(watched.global, 'version: 1\nterms:\n  - canonical: Ashlr.AI\n    aliases: [Ashler]\n');
      h.clipboard = 'c Ashler';
      await vi.advanceTimersByTimeAsync(250);
      await vi.waitFor(() => expect(core.loadLexicon).toHaveBeenCalledTimes(2));
      // A new trust.json counts too (a project file trusted from another shell).
      writeFileSync(watched.trust, '{}\n');
      h.clipboard = 'd Ashler';
      await vi.advanceTimersByTimeAsync(250);
      await vi.waitFor(() => expect(core.loadLexicon).toHaveBeenCalledTimes(3));
      h.controller.abort();
      await h.done;
    } finally {
      watched.global = '/nonexistent/lexicon.yaml';
      watched.trust = '/nonexistent/trust.json';
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not apply cached terms after a trust change if reloading fails', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'lexicon-daemon-trust-'));
    watched.trust = join(dir, 'trust.json');
    try {
      const h = start('first Ashler');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.write).toHaveBeenCalledTimes(1);
      writeFileSync(watched.trust, '{}');
      vi.mocked(core.loadLexicon).mockRejectedValueOnce(new Error('reload failed'));
      h.clipboard = 'second Ashler';
      await vi.advanceTimersByTimeAsync(250);
      expect(h.write).toHaveBeenCalledTimes(1);
      // The unchanged clipboard is retried after the transient failure.
      await vi.advanceTimersByTimeAsync(250);
      expect(h.write).toHaveBeenCalledTimes(2);
      h.controller.abort();
      await h.done;
    } finally {
      watched.trust = '/nonexistent/trust.json';
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Catches: the first ctrl-C waited for the poll in flight and removed its
  // listener, so a second ctrl-C during a clipboard tool that hangs did
  // nothing the daemon could answer.
  it('a second ctrl-C while a poll is in flight exits at once', async () => {
    let release: (s: string) => void = () => undefined;
    const read = vi.fn(() => new Promise<string>((r) => (release = r)));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const errs: string[] = [];
    const before = process.listenerCount('SIGINT');
    try {
      const done = runClipboardDaemon({ read, write: async () => undefined, quiet: false, out: () => undefined, err: (s) => errs.push(s), cwd: '/fake' });
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      process.emit('SIGINT');
      expect(exit).not.toHaveBeenCalled();
      expect(errs.join('')).toContain('ctrl-C again to stop now');
      process.emit('SIGINT');
      expect(exit).toHaveBeenCalledWith(130);
      release('x');
      await done;
      expect(process.listenerCount('SIGINT')).toBe(before);
    } finally {
      exit.mockRestore();
    }
  });

  it('a ctrl-C with no poll in flight stops without forcing, and leaves no listener', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const before = process.listenerCount('SIGINT');
    try {
      const done = runClipboardDaemon({ read: async () => 'x', write: async () => undefined, quiet: true, cwd: '/fake' });
      await vi.advanceTimersByTimeAsync(10);
      process.emit('SIGINT');
      await done;
      expect(exit).not.toHaveBeenCalled();
      expect(process.listenerCount('SIGINT')).toBe(before);
    } finally {
      exit.mockRestore();
    }
  });

  // Catches: a graceful ctrl-C (or SIGTERM) exited 0 while the forced second
  // one exited 130 (143), so the status depended on whether a poll was in flight.
  it('the exit status follows the signal, graceful or forced: 130 for SIGINT, 143 for SIGTERM, 0 for an abort', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
        const done = runDaemonCommand({ read: async () => 'x', write: async () => undefined, quiet: true, cwd: '/fake' });
        await vi.advanceTimersByTimeAsync(10);
        process.emit(sig);
        expect(await done).toBe(code);
        expect(await (async () => {
          const loop = runClipboardDaemon({ read: async () => 'x', write: async () => undefined, quiet: true, cwd: '/fake' });
          await vi.advanceTimersByTimeAsync(10);
          process.emit(sig);
          return loop;
        })()).toBe(sig);
      }
      // A graceful stop with a poll in flight carries the signal too.
      let release: (s: string) => void = () => undefined;
      const read = vi.fn(() => new Promise<string>((r) => (release = r)));
      const waiting = runDaemonCommand({ read, write: async () => undefined, quiet: true, cwd: '/fake' });
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      process.emit('SIGTERM');
      release('x');
      expect(await waiting).toBe(143);
      const controller = new AbortController();
      const aborted = runDaemonCommand({ read: async () => 'x', write: async () => undefined, quiet: true, cwd: '/fake', signal: controller.signal });
      await vi.advanceTimersByTimeAsync(10);
      controller.abort();
      expect(await aborted).toBe(0);
      expect(exit).not.toHaveBeenCalled();
    } finally {
      exit.mockRestore();
    }
  });

  it('resolves immediately when started with an already-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    const read = vi.fn(async () => 'x');
    await runClipboardDaemon({ read, write: async () => undefined, signal: controller.signal, quiet: true });
    expect(read).not.toHaveBeenCalled();
  });

  // Catches: lastSeen was set before the write, so a write that failed once
  // (a clipboard tool that hiccuped) was never retried for that text.
  it('retries a write that failed on the next poll, and reports the failure once', async () => {
    const h = start('meet Ashler');
    h.write.mockRejectedValueOnce(new Error('wl-copy exited with code 1: compositor busy'));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.write).toHaveBeenCalledTimes(1);
    expect(h.clipboard).toBe('meet Ashler');
    expect(h.err.join('')).toContain('compositor busy');
    await vi.advanceTimersByTimeAsync(250);
    expect(h.write).toHaveBeenCalledTimes(2);
    expect(h.clipboard).toBe('meet Ashlr.AI');
    await vi.advanceTimersByTimeAsync(250 * 3);
    expect(h.write).toHaveBeenCalledTimes(2);
    expect(h.err.join('')).toMatch(/working again/);
    h.controller.abort();
    await h.done;
  });

  it('throws with an install hint on Linux when no clipboard tool is on PATH', async () => {
    await expect(runClipboardDaemon({ quiet: true, platform: 'linux', env: { PATH: '' } })).rejects.toThrow(/wl-clipboard.*xclip/);
  });

  it('completes a single injected read function from the detected backend', async () => {
    const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
    const exec: ClipboardExec = async (cmd, args, stdin) => {
      calls.push({ cmd, args: [...args], stdin });
      return '';
    };
    const controller = new AbortController();
    const read = vi.fn(async () => 'meet Ashler');
    const done = runClipboardDaemon({ read, exec, backend: 'pbcopy', quiet: true, signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([{ cmd: 'pbcopy', args: [], stdin: 'meet Ashlr.AI' }]);
    controller.abort();
    await done;
  });
});

// ---------------------------------------------------------------------------
// Once mode

function onceHarness(initial: string) {
  const h = { clipboard: initial, out: [] as string[], err: [] as string[] };
  const read = vi.fn(async () => h.clipboard);
  const write = vi.fn(async (s: string) => {
    h.clipboard = s;
  });
  return { h, read, write, out: (s: string) => h.out.push(s), err: (s: string) => h.err.push(s) };
}

describe('runClipboardOnce', () => {
  it('changed text is written back once and summarized', async () => {
    const { h, read, write, out, err } = onceHarness('meet Ashler');
    const result = await runClipboardOnce({ read, write, out, err });
    expect(read).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith('meet Ashlr.AI');
    expect(h.clipboard).toBe('meet Ashlr.AI');
    expect(result).toEqual({ changed: true, written: true, corrections: 1, pasted: false });
    const report = h.out.join('');
    expect(report).toMatch(/^1 correction\n/);
    expect(report).toContain('"Ashler" -> "Ashlr.AI"');
    expect(report).not.toMatch(/\[\d\d:\d\d:\d\d\]/);
  });

  it('records hits after the write; a failing recordHits is reported on err without changing the result', async () => {
    const ok = onceHarness('meet Ashler');
    await runClipboardOnce({ read: ok.read, write: ok.write, out: ok.out, err: ok.err, cwd: '/fake/cwd' });
    expect(core.recordHits).toHaveBeenCalledWith(['Ashlr.AI'], { cwd: '/fake/cwd', loaded: expect.objectContaining({ global: expect.objectContaining({ path: '/g' }) }) });

    vi.mocked(core.recordHits).mockRejectedValueOnce(new Error('disk full'));
    const { h, read, write, out, err } = onceHarness('meet Ashler');
    const result = await runClipboardOnce({ read, write, out, err, cwd: '/fake/cwd' });
    expect(result).toEqual({ changed: true, written: true, corrections: 1, pasted: false });
    expect(h.out.join('')).toMatch(/^1 correction\n/);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.err.join('')).toContain('recordHits: disk full');

    const dry = onceHarness('meet Ashler');
    vi.mocked(core.recordHits).mockClear();
    await runClipboardOnce({ read: dry.read, write: dry.write, out: dry.out, err: dry.err, dryRun: true });
    expect(core.recordHits).not.toHaveBeenCalled();
    // Catches: `daemon --once --dry-run` printed `(dry-run) 1 correction` and never said the clipboard was left as it was.
    expect(dry.h.out.join('')).toMatch(/^\(dry-run\) 1 correction; the clipboard was left unchanged\n/);
    expect(dry.write).not.toHaveBeenCalled();
  });

  it('binary content is left as it was and said so', async () => {
    const write = vi.fn(async () => undefined);
    const out: string[] = [];
    const res = await runClipboardOnce({ read: async () => '\uFFFDPNG\r\n\u0000Ashler', write, out: (s) => out.push(s), err: () => undefined, cwd: '/fake' });
    expect(res).toEqual({ changed: false, written: false, corrections: 0, pasted: false });
    expect(write).not.toHaveBeenCalled();
    expect(core.normalize).not.toHaveBeenCalled();
    expect(out.join('')).toBe('no changes (clipboard holds binary data, not text; left as it was)\n');
  });

  it('unchanged text is not written and prints "no changes"', async () => {
    const { h, read, write, out, err } = onceHarness('nothing to fix');
    const result = await runClipboardOnce({ read, write, out, err });
    expect(write).not.toHaveBeenCalled();
    expect(result).toEqual({ changed: false, written: false, corrections: 0, pasted: false });
    expect(h.out.join('')).toBe('no changes\n');
  });

  // Catches: with no terms every clipboard answered a bare "no changes",
  // which reads as nothing to fix, naming no way to add a term.
  it('says the lexicon has no terms, and how to add one, when it corrects nothing', async () => {
    const empty = { version: 1 as const, terms: [] };
    vi.mocked(core.loadLexicon).mockResolvedValueOnce({ merged: empty, global: { path: '/g', scope: 'global', lexicon: empty, exists: false } });
    const { h, read, write, out, err } = onceHarness('meet Ashley');
    await runClipboardOnce({ read, write, out, err });
    expect(h.out.join('')).toBe('no changes (the lexicon has no terms yet; run `lexicon setup`, or add one with: lexicon learn <heard> <meant>)\n');

    vi.mocked(core.loadLexicon).mockResolvedValueOnce({
      merged: empty,
      global: { path: '/g', scope: 'global', lexicon: empty, exists: false },
      skippedProject: { path: '/r/.lexicon.yaml', scope: 'project', lexicon: empty, exists: true },
    });
    const skipped = onceHarness('meet Ashley');
    await runClipboardOnce({ read: skipped.read, write: skipped.write, out: skipped.out, err: skipped.err });
    expect(skipped.h.out.join('')).toBe('no changes (the project lexicon is not trusted, so its terms were not used; review it and run `lexicon trust`)\n');
  });

  it('empty clipboard prints no changes and never normalizes', async () => {
    const { h, read, write, out, err } = onceHarness('');
    await runClipboardOnce({ read, write, out, err });
    expect(core.normalize).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(h.out.join('')).toContain('no changes (clipboard is empty');
  });

  it('dryRun reports without writing', async () => {
    const { h, read, write, out, err } = onceHarness('meet Ashler');
    const result = await runClipboardOnce({ read, write, out, err, dryRun: true });
    expect(write).not.toHaveBeenCalled();
    expect(result.changed).toBe(true);
    expect(result.written).toBe(false);
    expect(h.out.join('')).toMatch(/^\(dry-run\) 1 correction/);
  });

  it('--paste sends the keystroke on darwin (even when unchanged) and reports failure with the Accessibility hint', async () => {
    const { read, write, out, err } = onceHarness('nothing to fix');
    const sendPaste = vi.fn(async () => undefined);
    const result = await runClipboardOnce({ read, write, out, err, paste: true, platform: 'darwin', sendPaste });
    expect(sendPaste).toHaveBeenCalledTimes(1);
    expect(result.pasted).toBe(true);

    const failing = vi.fn(async () => {
      throw new ExecError('osascript', 1, 'osascript is not allowed to send keystrokes (1002)');
    });
    await expect(runClipboardOnce({ read, write, out, err, paste: true, platform: 'darwin', sendPaste: failing })).rejects.toThrow(
      /Accessibility/,
    );
  });

  it('--paste does not paste binary or letterless clipboard contents, and says why', async () => {
    for (const [clip, why] of [
      ['\uFFFDPNG\u0000', 'clipboard holds binary data, not text'],
      ['1234 5678', 'clipboard has no letters to correct'],
    ] as const) {
      const sendPaste = vi.fn(async () => undefined);
      const errs: string[] = [];
      const res = await runClipboardOnce({ read: async () => clip, write: async () => undefined, out: () => undefined, err: (s) => errs.push(s), paste: true, platform: 'darwin', sendPaste });
      expect(sendPaste).not.toHaveBeenCalled();
      expect(res.pasted).toBe(false);
      expect(errs.join('')).toBe(`--paste skipped: ${why}, so it was left as it was and nothing was pasted\n`);
    }
  });

  it('--paste uses osascript through exec by default', async () => {
    const { read, write, out, err } = onceHarness('meet Ashler');
    const exec = vi.fn<ClipboardExec>(async () => '');
    await runClipboardOnce({ read, write, out, err, paste: true, platform: 'darwin', exec });
    expect(exec).toHaveBeenCalledWith('osascript', ['-e', 'tell application "System Events" to keystroke "v" using command down']);
  });

  it('--paste off macOS is skipped with a message, exit stays clean', async () => {
    const { h, read, write, out, err } = onceHarness('meet Ashler');
    const sendPaste = vi.fn(async () => undefined);
    const result = await runClipboardOnce({ read, write, out, err, paste: true, platform: 'linux', sendPaste });
    expect(sendPaste).not.toHaveBeenCalled();
    expect(result.pasted).toBe(false);
    expect(result.written).toBe(true);
    expect(h.err.join('')).toMatch(/macOS-only/);
  });

  // Catches: off macOS, --paste said "the text is on the clipboard" when the
  // clipboard held binary data or nothing, which was never looked at.
  it('--paste off macOS does not claim text is on a clipboard that holds none', async () => {
    for (const [content, why] of [
      ['', 'clipboard is empty or not text'],
      ['PNG\u0000\u0001data', 'clipboard holds binary data, not text'],
    ] as const) {
      const { h, read, write, out, err } = onceHarness(content);
      await runClipboardOnce({ read, write, out, err, paste: true, platform: 'linux' });
      const said = h.err.join('');
      expect(said).not.toContain('the text is on the clipboard');
      expect(said).toBe(`--paste is macOS-only (uses osascript), and the clipboard holds no text to paste (${why}); it was left as it was (platform: linux)\n`);
    }
  });
});

describe('runDaemonCommand', () => {
  // Catches: a forced --backend powershell always ran (and checked for)
  // `powershell`, so with only PowerShell 7 on PATH it was refused though
  // `pwsh` runs the same scripts, which detection already falls back to.
  it.skipIf(process.platform === 'win32')('--backend powershell uses pwsh when powershell is not on PATH, and names both when neither is', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lexicon-pwsh-'));
    try {
      await writeFile(path.join(dir, 'pwsh'), '#!/bin/sh\n', { mode: 0o755 });
      const out: string[] = [];
      const err: string[] = [];
      expect(await runDaemonCommand({ which: true, backend: 'powershell', platform: 'linux', env: { PATH: dir }, paste: false, out: (s) => out.push(s), err: (s) => err.push(s) })).toBe(0);
      expect(out.join('')).toBe('clipboard backend: powershell (pwsh Get-Clipboard -Raw / Set-Clipboard (Windows))\n');
      out.length = 0;
      expect(await runDaemonCommand({ which: true, backend: 'powershell', platform: 'linux', env: { PATH: '' }, paste: false, out: (s) => out.push(s), err: (s) => err.push(s) })).toBe(1);
      expect(err.join('')).toContain('--backend powershell: powershell and pwsh not found on PATH (it ships with Windows; check your PATH, or install PowerShell 7 as pwsh)');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('--which prints the backend and exits 0; exits 1 with the hint when none', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const push = (s: string) => out.push(s);
    // An injected exec stands in for the tool, so no PATH check applies.
    expect(
      await runDaemonCommand({ which: true, backend: 'xclip', platform: 'linux', exec: async () => '', paste: false, out: push, err: (s) => err.push(s) }),
    ).toBe(0);
    // `paste: false` is what the CLI passes without --paste: no --paste line off macOS.
    expect(out.join('')).toBe('clipboard backend: xclip (xclip -selection clipboard -o / -i (X11))\n');

    // A forced backend whose tool is missing is refused with the install hint, not reported as usable.
    out.length = 0;
    expect(await runDaemonCommand({ which: true, backend: 'xclip', platform: 'linux', env: { PATH: '' }, out: push, err: (s) => err.push(s) })).toBe(1);
    expect(err.join('')).toContain('--backend xclip: xclip not found on PATH (install it: sudo apt install xclip)');
    expect(out).toEqual([]);
    await expect(runClipboardOnce({ backend: 'wl', platform: 'linux', env: { PATH: '' }, out: push })).rejects.toThrow(
      /wl-paste and wl-copy not found on PATH/,
    );
    err.length = 0;

    out.length = 0;
    expect(await runDaemonCommand({ which: true, platform: 'linux', env: { PATH: '' }, out: push, err: (s) => err.push(s) })).toBe(1);
    expect(err.join('')).toMatch(/no clipboard backend: .*wl-clipboard/);
  });

  it('--once dispatches to once mode and returns 0', async () => {
    const { h, read, write, out, err } = onceHarness('meet Ashler');
    expect(await runDaemonCommand({ once: true, read, write, out, err })).toBe(0);
    expect(h.clipboard).toBe('meet Ashlr.AI');
  });

  // Catches: --dry-run --paste pasted the uncorrected clipboard into the
  // frontmost app without a word.
  it('--once --paste --dry-run is refused before the clipboard is read or anything is pasted', async () => {
    const read = vi.fn(async () => 'meet Ashler');
    const sendPaste = vi.fn(async () => undefined);
    const write = vi.fn(async () => undefined);
    for (const run of [
      () => runDaemonCommand({ once: true, paste: true, dryRun: true, read, write, sendPaste, platform: 'darwin' }),
      () => runClipboardOnce({ paste: true, dryRun: true, read, write, sendPaste, platform: 'darwin' }),
    ]) {
      await expect(run()).rejects.toThrow('--paste cannot be combined with --dry-run');
    }
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(sendPaste).not.toHaveBeenCalled();
  });

  it('--paste without --once is rejected', async () => {
    // Catches: the refusal named no command to run instead.
    await expect(runDaemonCommand({ paste: true, read: async () => '', write: async () => undefined })).rejects.toMatchObject({
      message: expect.stringContaining('--paste works only with --once'),
      nextStep: 'correct the clipboard once and paste on macOS with: lexicon daemon --once --paste',
    });
  });
});

// ---------------------------------------------------------------------------
// Backends (never spawn: every backend takes an injected exec)

interface Call {
  cmd: string;
  args: readonly string[];
  stdin?: string;
}

function fakeExec(reply: (call: Call) => string | Error): { exec: ClipboardExec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: ClipboardExec = async (cmd, args, stdin) => {
    const call: Call = stdin === undefined ? { cmd, args } : { cmd, args, stdin };
    calls.push(call);
    const r = reply(call);
    if (r instanceof Error) throw r;
    return r;
  };
  return { exec, calls };
}

describe('clipboard backends', () => {
  it('powershell: CRLF is normalized on read and restored on write; LF stays LF', async () => {
    let clipboard = 'meet Ashler\r\nsecond line\r\n';
    const { exec, calls } = fakeExec(({ cmd, args, stdin }) => {
      expect(cmd).toBe('powershell');
      expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
      if (stdin === undefined) {
        expect(args[3]).toContain('Get-Clipboard -Raw');
        return clipboard;
      }
      expect(args[3]).toContain('Set-Clipboard');
      clipboard = stdin;
      return '';
    });
    const backend = powershellBackend(exec);
    expect(await backend.read()).toBe('meet Ashler\nsecond line\n');
    await backend.write('meet Ashlr.AI\nsecond line\n');
    expect(clipboard).toBe('meet Ashlr.AI\r\nsecond line\r\n');
    expect(calls).toHaveLength(2);

    clipboard = 'plain\nlf';
    expect(await backend.read()).toBe('plain\nlf');
    await backend.write('plain\nLF');
    expect(clipboard).toBe('plain\nLF');
  });

  // Catches: a clipboard with both CRLF and LF line breaks was read as all
  // LF and written back as all CRLF, changing lines no correction touched.
  it('powershell: text with mixed line breaks is passed through as it is', async () => {
    let clipboard = 'meet Ashler\r\nsecond\nthird\r\n';
    const { exec } = fakeExec(({ stdin }) => {
      if (stdin === undefined) return clipboard;
      clipboard = stdin;
      return '';
    });
    const backend = powershellBackend(exec);
    expect(await backend.read()).toBe('meet Ashler\r\nsecond\nthird\r\n');
    await backend.write('meet Ashlr.AI\r\nsecond\nthird\r\n');
    expect(clipboard).toBe('meet Ashlr.AI\r\nsecond\nthird\r\n');
  });

  // Catches: [Console]::OutputEncoding = [Text.Encoding]::UTF8 makes Windows
  // PowerShell 5.1 write a byte order mark ahead of redirected output, so the
  // read began with U+FEFF and the corrected text written back carried it.
  it('powershell: a byte order mark ahead of the clipboard text is dropped, and none is asked for', async () => {
    let written: string | undefined;
    const { exec, calls } = fakeExec(({ stdin }) => {
      if (stdin === undefined) return '\uFEFFmeet Ashler';
      written = stdin;
      return '';
    });
    const backend = powershellBackend(exec);
    expect(await backend.read()).toBe('meet Ashler');
    await backend.write('meet Ashlr.AI');
    expect(written).toBe('meet Ashlr.AI');
    for (const call of calls) {
      expect(call.args[3]).toContain('New-Object System.Text.UTF8Encoding $false');
      expect(call.args[3]).not.toContain('[Text.Encoding]::UTF8');
    }
  });

  it('every backend returns "" when the tool exits non-zero (empty / non-text clipboard)', async () => {
    const { exec } = fakeExec(({ cmd }) => new ExecError(cmd, 1, 'Nothing is copied'));
    for (const name of ['pbcopy', 'wl', 'xclip', 'xsel', 'powershell'] as const) {
      expect(await createClipboardBackend(name, exec).read()).toBe('');
    }
  });

  it('a missing binary or a display problem is not swallowed', async () => {
    const enoent = Object.assign(new Error('spawn xclip ENOENT'), { code: 'ENOENT' });
    const { exec } = fakeExec(() => enoent);
    await expect(createClipboardBackend('xclip', exec).read()).rejects.toThrow(/ENOENT/);
    const { exec: noDisplay } = fakeExec(() => new ExecError('xclip', 1, "Error: Can't open display: (null)"));
    await expect(createClipboardBackend('xclip', noDisplay).read()).rejects.toThrow(/display/);
  });

  it('uses the documented commands', async () => {
    const { exec, calls } = fakeExec(() => 'x');
    await createClipboardBackend('pbcopy', exec).read();
    await createClipboardBackend('pbcopy', exec).write('a');
    await createClipboardBackend('wl', exec).read();
    await createClipboardBackend('wl', exec).write('b');
    await createClipboardBackend('xclip', exec).read();
    await createClipboardBackend('xclip', exec).write('c');
    await createClipboardBackend('xsel', exec).read();
    await createClipboardBackend('xsel', exec).write('d');
    expect(calls).toEqual([
      { cmd: 'pbpaste', args: [] },
      { cmd: 'pbcopy', args: [], stdin: 'a' },
      { cmd: 'wl-paste', args: ['--no-newline', '--type', 'text'] },
      { cmd: 'wl-copy', args: ['--type', 'text/plain'], stdin: 'b' },
      { cmd: 'xclip', args: ['-selection', 'clipboard', '-o'] },
      { cmd: 'xclip', args: ['-selection', 'clipboard', '-i'], stdin: 'c' },
      { cmd: 'xsel', args: ['--clipboard', '--output'] },
      { cmd: 'xsel', args: ['--clipboard', '--input'], stdin: 'd' },
    ]);
  });
});

describe('detectClipboardBackend', () => {
  const which = (...available: string[]) => async (bin: string) => available.includes(bin);

  it('darwin -> pbcopy', async () => {
    expect((await detectClipboardBackend('darwin', {}, which('pbpaste', 'pbcopy'))).name).toBe('pbcopy');
    const missing = await detectClipboardBackend('darwin', {}, which()).then(() => new Error('expected a refusal'), (e: unknown) => e as Error);
    expect(missing.message).toMatch(/pbpaste/);
    expect(nextStepOf(missing)).toContain('lexicon daemon --which');
  });

  it('linux + WAYLAND_DISPLAY + wl-paste/wl-copy -> wl', async () => {
    expect((await detectClipboardBackend('linux', { WAYLAND_DISPLAY: 'wayland-0' }, which('wl-paste', 'wl-copy', 'xclip'))).name).toBe('wl');
  });

  it('linux with WAYLAND_DISPLAY but no wl-clipboard, or no WAYLAND_DISPLAY -> xclip', async () => {
    expect((await detectClipboardBackend('linux', { WAYLAND_DISPLAY: 'wayland-0' }, which('xclip'))).name).toBe('xclip');
    expect((await detectClipboardBackend('linux', { DISPLAY: ':0' }, which('wl-paste', 'wl-copy', 'xclip'))).name).toBe('xclip');
  });

  it('linux xsel as last resort', async () => {
    expect((await detectClipboardBackend('linux', {}, which('xsel'))).name).toBe('xsel');
  });

  it('linux none -> error with install hint', async () => {
    await expect(detectClipboardBackend('linux', { DISPLAY: ':0' }, which())).rejects.toThrow(
      /X11 session.*sudo apt install wl-clipboard.*sudo apt install xclip/,
    );
  });

  // Catches: an unsupported platform was named with no way forward.
  it('an unsupported platform names --backend and lexicon normalize', async () => {
    await expect(detectClipboardBackend('android', {}, which('xclip'))).rejects.toMatchObject({
      message: 'clipboard daemon does not support platform "android"',
      nextStep:
        'pass --backend <pbcopy|wl|xclip|xsel|powershell> if one of those tools works here, or pipe the text through lexicon normalize instead',
    });
  });

  it('win32 -> powershell (pwsh fallback)', async () => {
    const ps = await detectClipboardBackend('win32', {}, which('powershell'));
    expect(ps.name).toBe('powershell');
    expect(ps.description).toMatch(/^powershell /);
    const pwsh = await detectClipboardBackend('win32', {}, which('pwsh'));
    expect(pwsh.description).toMatch(/^pwsh /);
    await expect(detectClipboardBackend('win32', {}, which())).rejects.toThrow(/powershell/);
  });

  it('unknown platform -> error', async () => {
    await expect(detectClipboardBackend('haiku' as NodeJS.Platform, {}, which())).rejects.toThrow(/does not support/);
  });
});

// ---------------------------------------------------------------------------
// A clipboard too large to correct, read through a real process

describe('a clipboard too large to correct', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  /** An exec whose reads print `size()` bytes of "Ashler " from a real node process (or `small` when size() is 0). */
  function bigExec(size: () => number, small = '') {
    const writes: string[] = [];
    let oversizedReads = 0;
    const exec: ClipboardExec = async (_cmd, _args, stdin) => {
      if (stdin !== undefined) {
        writes.push(stdin);
        return '';
      }
      const n = size();
      if (n === 0) return small;
      try {
        return await backends.defaultClipboardExec(process.execPath, ['-e', `process.stdout.write('Ashler '.repeat(${Math.ceil(n / 7)}))`]);
      } finally {
        oversizedReads += 1;
      }
    };
    return { exec, writes, oversizedReads: () => oversizedReads };
  }

  // Catches: past 16 MB the read failed and was swallowed, so --once said
  // "clipboard is empty or not text" while 20k chars..16 MB said "too large".
  it('--once says "too large" for a clipboard over 16 MB, as it does under it, and exits cleanly', async () => {
    for (const bytes of [100_000, 17 * 1024 * 1024]) {
      const { exec, writes } = bigExec(() => bytes);
      const out: string[] = [];
      const res = await runClipboardOnce({ backend: 'xclip', exec, platform: 'linux', out: (s) => out.push(s), err: () => undefined, cwd: '/fake' });
      expect(out.join(''), String(bytes)).toBe('no changes (clipboard too large)\n');
      expect(res).toEqual({ changed: false, written: false, corrections: 0, pasted: false });
      expect(writes).toEqual([]);
    }
    expect(await runDaemonCommand({ once: true, backend: 'xclip', exec: bigExec(() => 17 * 1024 * 1024).exec, platform: 'linux', out: () => undefined, err: () => undefined, cwd: '/fake' })).toBe(0);
  }, 20_000);

  // The read stops at MAX_CLIPBOARD_READ_BYTES instead of buffering up to 16 MB on every poll.
  it('the default exec stops reading at MAX_CLIPBOARD_READ_BYTES, which still covers MAX_CLIPBOARD_CHARS of any text', async () => {
    const { MAX_CLIPBOARD_CHARS } = await import('../src/daemon/clipboard.js');
    expect(backends.MAX_CLIPBOARD_READ_BYTES).toBeGreaterThanOrEqual(3 * MAX_CLIPBOARD_CHARS);
    expect(backends.MAX_CLIPBOARD_READ_BYTES).toBeLessThan(1024 * 1024);
    const over = backends.MAX_CLIPBOARD_READ_BYTES + 10;
    await expect(backends.defaultClipboardExec(process.execPath, ['-e', `process.stdout.write('a'.repeat(${over}))`])).rejects.toMatchObject({ name: 'ClipboardTooLargeError' });
    const ok = await backends.defaultClipboardExec(process.execPath, ['-e', `process.stdout.write('a'.repeat(${backends.MAX_CLIPBOARD_READ_BYTES}))`]);
    expect(ok.length).toBe(backends.MAX_CLIPBOARD_READ_BYTES);
  });

  // Catches: a cold powershell.exe start on a busy Windows machine ran past
  // the 5 s limit, so a clipboard that was answering was reported as hung.
  it('gives the PowerShell backend a longer limit than the other clipboard tools', () => {
    expect(backends.POWERSHELL_EXEC_TIMEOUT_MS).toBeGreaterThanOrEqual(4 * backends.CLIPBOARD_EXEC_TIMEOUT_MS);
  });

  // Catches: a clipboard tool that never exits (`xclip -o` waiting on a
  // selection owner that does not answer) left the read unsettled forever:
  // the watcher stopped polling without a word and the child kept the
  // process alive past ctrl-C. It is now killed and reported.
  it('the default exec stops a tool that runs past its timeout, and a read reports it rather than an empty clipboard', async () => {
    expect(backends.CLIPBOARD_EXEC_TIMEOUT_MS).toBeGreaterThan(0);
    const started = Date.now();
    await expect(backends.defaultClipboardExec(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], undefined, 300)).rejects.toMatchObject({
      name: 'ClipboardTimeoutError',
      message: expect.stringContaining('did not finish within 300 ms'),
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    // A write that hangs is stopped the same way.
    await expect(backends.defaultClipboardExec(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], 'text', 300)).rejects.toMatchObject({ name: 'ClipboardTimeoutError' });
    const { exec } = fakeExec(({ cmd }) => new backends.ClipboardTimeoutError(cmd, 5000));
    for (const name of ['pbcopy', 'wl', 'xclip', 'xsel', 'powershell'] as const) {
      await expect(createClipboardBackend(name, exec).read()).rejects.toMatchObject({ name: 'ClipboardTimeoutError' });
    }
  }, 20_000);

  // Catches: a read kept every byte the tool printed on stderr, unbounded,
  // while a write's was capped.
  it('a failed read keeps at most the capped stderr in its error', async () => {
    const big = backends.MAX_CLIPBOARD_WRITE_STDERR_BYTES * 4;
    const err = (await backends
      .defaultClipboardExec(process.execPath, ['-e', `process.stderr.write('e'.repeat(${big}), () => process.exit(2))`])
      .catch((e: unknown) => e)) as InstanceType<typeof backends.ExecError>;
    expect(err).toMatchObject({ name: 'ExecError', exitCode: 2 });
    expect(err.stderr.length).toBe(backends.MAX_CLIPBOARD_WRITE_STDERR_BYTES);
  }, 20_000);

  // Catches: a write's stderr was 'ignore', so a clipboard tool that refused
  // the write (no display, a locked pasteboard) was reported only as
  // "exited with code N". Its stderr is now kept, bounded, in the error; and
  // a child the tool forks with the pipe inherited (xclip -i) still does not
  // hold the write open.
  it('a failed write names what the tool printed on stderr, bounded, and a forked child does not hold a write open', async () => {
    await expect(
      backends.defaultClipboardExec(process.execPath, ['-e', "process.stdin.resume(); process.stdin.on('end', () => { process.stderr.write('Error: Can\\'t open display: :0\\n'); process.exit(1); })"], 'text'),
    ).rejects.toMatchObject({ name: 'ExecError', exitCode: 1, message: expect.stringContaining("Can't open display: :0") });
    const big = backends.MAX_CLIPBOARD_WRITE_STDERR_BYTES * 4;
    const err = (await backends
      .defaultClipboardExec(process.execPath, ['-e', `process.stderr.write('e'.repeat(${big}), () => process.exit(2))`], 'text')
      .catch((e: unknown) => e)) as InstanceType<typeof backends.ExecError>;
    expect(err).toMatchObject({ name: 'ExecError', exitCode: 2 });
    expect(err.stderr.length).toBe(backends.MAX_CLIPBOARD_WRITE_STDERR_BYTES);
    // The parent exits at once; the grandchild keeps stderr open.
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-daemon-fork-'));
    const pidFile = path.join(dir, 'child.pid');
    const forker = [
      'const { spawn } = require("node:child_process");',
      'const { writeFileSync } = require("node:fs");',
      'const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { detached: true, stdio: ["ignore", "ignore", "inherit"] });',
      `writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`,
      'c.unref();',
      'process.exit(0);',
    ].join('\n');
    let childPid: number | undefined;
    try {
      await expect(backends.defaultClipboardExec(process.execPath, ['-e', forker], 'text')).resolves.toBe('');
      childPid = Number((await fs.readFile(pidFile, 'utf8')).trim());
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      expect(() => process.kill(childPid!, 0)).not.toThrow();
    } finally {
      if (childPid !== undefined) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 20_000);

  it('the loop skips a too-large clipboard without reporting an error, then corrects the next copy', async () => {
    let bytes = 17 * 1024 * 1024;
    const { exec, writes, oversizedReads } = bigExec(() => bytes, 'meet Ashler');
    const err: string[] = [];
    const controller = new AbortController();
    const done = runClipboardDaemon({ intervalMs: 20, backend: 'xclip', exec, platform: 'linux', quiet: true, signal: controller.signal, err: (s) => err.push(s), cwd: '/fake' });
    await vi.waitFor(() => expect(oversizedReads()).toBeGreaterThanOrEqual(2), { timeout: 10_000 });
    expect(writes).toEqual([]);
    expect(err).toEqual([]);
    bytes = 0;
    await vi.waitFor(() => expect(writes).toEqual(['meet Ashlr.AI']), { timeout: 5_000 });
    controller.abort();
    await done;
  }, 20_000);

  // Catches: --paste pasted a clipboard it had left as it was, so a shortcut
  // meant to paste dictated text pasted a 17 MB buffer instead.
  it('--paste does not paste a clipboard that was too large to correct, and says why', async () => {
    const { exec } = bigExec(() => 17 * 1024 * 1024);
    const sendPaste = vi.fn(async () => undefined);
    const errs: string[] = [];
    const res = await runClipboardOnce({ backend: 'pbcopy', exec, platform: 'darwin', paste: true, sendPaste, out: () => undefined, err: (s) => errs.push(s), cwd: '/fake' });
    expect(sendPaste).not.toHaveBeenCalled();
    expect(res.pasted).toBe(false);
    expect(errs.join('')).toBe('--paste skipped: clipboard too large, so it was left as it was and nothing was pasted\n');
  });
});

// Catches: pbpaste and pbcopy ran with the caller's environment, so under
// launchd, cron or `env -i` (no LANG, LC_CTYPE or LC_ALL) they used a legacy
// encoding and a non-ASCII clipboard (Zoë, 東京) came back as mojibake.
describe('pbcopy locale', () => {
  it('passes a UTF-8 LANG and LC_CTYPE to pbpaste and pbcopy when the caller names no locale', async () => {
    const seen: { cmd: string; env?: NodeJS.ProcessEnv }[] = [];
    const exec: ClipboardExec = async (cmd, _args, _stdin, opts) => {
      seen.push({ cmd, env: opts?.env });
      return '';
    };
    const bare = backends.pbcopyBackend(exec, { PATH: '/usr/bin' });
    await bare.read();
    await bare.write('Zoë');
    expect(seen.map((s) => [s.cmd, s.env?.LANG, s.env?.LC_CTYPE, s.env?.PATH])).toEqual([
      ['pbpaste', 'en_US.UTF-8', 'en_US.UTF-8', '/usr/bin'],
      ['pbcopy', 'en_US.UTF-8', 'en_US.UTF-8', '/usr/bin'],
    ]);
    // A locale the caller set is kept as is.
    seen.length = 0;
    await backends.createClipboardBackend('pbcopy', exec, 'powershell', { LANG: 'de_DE.UTF-8' }).read();
    expect(seen[0].env).toEqual({ LANG: 'de_DE.UTF-8' });
    expect(backends.utf8LocaleEnv({ LC_ALL: 'C' })).toEqual({ LC_ALL: 'C' });
    expect(backends.utf8LocaleEnv({ LANG: '' })).toMatchObject({ LANG: 'en_US.UTF-8', LC_CTYPE: 'en_US.UTF-8' });
  });

  it('defaultClipboardExec runs the child with the env it is given', async () => {
    const out = await backends.defaultClipboardExec(process.execPath, ['-e', 'process.stdout.write(String(process.env.LEXICON_PB_PROBE))'], undefined, { env: { ...process.env, LEXICON_PB_PROBE: 'yes' } });
    expect(out).toBe('yes');
  });
});

describe('daemon helpers shared with the expander', () => {
  it('daemonSinks prefers the injected sinks and falls back to the process streams', () => {
    const seen: string[] = [];
    const injected = daemonSinks({ out: (s) => seen.push(`out:${s}`), err: (s) => seen.push(`err:${s}`) });
    injected.out('a');
    injected.err('b');
    expect(seen).toEqual(['out:a', 'err:b']);

    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const fallback = daemonSinks({});
      fallback.out('to stdout');
      fallback.err('to stderr');
      expect(stdout).toHaveBeenCalledWith('to stdout');
      expect(stderr).toHaveBeenCalledWith('to stderr');
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it('onStopRequest reports what asked to stop, and its return value removes every listener', () => {
    const before = { int: process.listenerCount('SIGINT'), term: process.listenerCount('SIGTERM') };
    const controller = new AbortController();
    const stops: string[] = [];
    const unlisten = onStopRequest(controller.signal, (by) => stops.push(by));
    expect(process.listenerCount('SIGINT')).toBe(before.int + 1);
    expect(process.listenerCount('SIGTERM')).toBe(before.term + 1);

    process.listeners('SIGINT').at(-1)?.('SIGINT');
    process.listeners('SIGTERM').at(-1)?.('SIGTERM');
    controller.abort();
    expect(stops).toEqual(['SIGINT', 'SIGTERM', 'abort']);

    unlisten();
    expect(process.listenerCount('SIGINT')).toBe(before.int);
    expect(process.listenerCount('SIGTERM')).toBe(before.term);

    // No signal to watch is fine, and a removed abort listener stays quiet.
    const late = new AbortController();
    onStopRequest(late.signal, (by) => stops.push(by))();
    late.abort();
    onStopRequest(undefined, (by) => stops.push(by))();
    expect(stops).toHaveLength(3);
  });
});
