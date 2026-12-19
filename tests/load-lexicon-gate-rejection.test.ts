import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * loadLexicon starts the trust gate (untrustedByPath) beside the global
 * lexicon read and awaits it only once that read settles. A gate that rejects
 * in the meantime must not be reported as an unhandled rejection: the load
 * still rejects with the gate's error, as before.
 */
const gateError = vi.hoisted(() => ({ value: undefined as Error | undefined }));

vi.mock('../src/core/trust.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/core/trust.js')>();
  return {
    ...real,
    untrustedByPath: (filePath: string, opts: unknown) =>
      gateError.value !== undefined
        ? Promise.reject(gateError.value)
        : real.untrustedByPath(filePath, opts as Parameters<typeof real.untrustedByPath>[1]),
  };
});

import { loadLexicon } from '../src/core/store.js';

describe('loadLexicon trust gate rejection', () => {
  let tmp: string;
  let globalPath: string;
  let root: string;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-gate-'));
    globalPath = path.join(tmp, 'config', 'lexicon.yaml');
    root = path.join(tmp, 'repo');
    await fs.mkdir(path.dirname(globalPath), { recursive: true });
    await fs.mkdir(path.join(root, '.git'), { recursive: true });
    await fs.writeFile(globalPath, 'version: 1\nterms:\n  - canonical: Ashlr\n    aliases: [Ashler]\n');
    await fs.writeFile(path.join(root, '.lexicon.yaml'), 'version: 1\nterms:\n  - canonical: P\n    aliases: []\n');
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(async () => {
    process.off('unhandledRejection', onUnhandled);
    gateError.value = undefined;
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('rejects with the gate error without an unhandled rejection while the global read is pending', async () => {
    const err = new Error('trust registry probe failed');
    gateError.value = err;
    await expect(loadLexicon({ cwd: root, globalPath, parseSkipped: false })).rejects.toBe(err);
    // Give Node a full macrotask turn to report anything left unhandled.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unhandled).toEqual([]);
  });

  it('still loads normally when the gate resolves', async () => {
    const loaded = await loadLexicon({ cwd: root, globalPath, parseSkipped: false });
    expect(loaded.projectTrust).toBe('untrusted');
    expect(loaded.merged.terms.map((t) => t.canonical)).toEqual(['Ashlr']);
    expect(unhandled).toEqual([]);
  });
});
