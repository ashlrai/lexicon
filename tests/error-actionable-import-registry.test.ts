import { afterEach, describe, expect, it, vi } from 'vitest';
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
