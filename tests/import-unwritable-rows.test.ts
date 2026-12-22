/**
 * A row whose canonical or alias holds a line break (a snippet such as an
 * email signature, not a word) is skipped by line, like an empty canonical,
 * in every format, and `lexicon import` writes the rest. Before, such a row
 * reached addTerm, which threw mid-import: the terms before it were already
 * written, and `--dry-run` had promised the whole file. A term refused at
 * write time (over a cap) still stops the import, and now says how many
 * terms went in before it.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runImport } from '../src/cli/cmd-import.js';
import type { ImportReport } from '../src/cli/cmd-import.js';
import { importLexicon } from '../src/core/importers/index.js';
import { LIMITS, readLexiconFile } from '../src/core/index.js';
import { makeIO } from './helpers.js';

const plist = (...entries: Array<[phrase: string, shortcut: string]>) =>
  '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<array>\n' +
  entries.map(([p, s]) => `<dict><key>phrase</key><string>${p}</string><key>shortcut</key><string>${s}</string></dict>\n`).join('') +
  '</array>\n</plist>\n';

describe('rows the lexicon cannot store', () => {
  it('skips a multi-line macOS text replacement (a signature) and keeps the words around it', () => {
    const result = importLexicon(plist(['Ashlr.AI', 'ashler'], ['Best,\nMason', 'sig'], ['Vercel', 'versel']), 'auto');
    expect(result.format).toBe('macos');
    expect(result.terms.map((t) => [t.canonical, t.aliases])).toEqual([
      ['Ashlr.AI', ['ashler']],
      ['Vercel', ['versel']],
    ]);
    expect(result.skipped).toEqual([{ line: 5, reason: 'canonical holds a line break or control character (a snippet, not a word)' }]);
  });

  it.each([
    ['wispr', 'word,replacement\nversel,Vercel\n"two\nlines",Thing\n', 3, 'an alias holds a line break'],
    ['csv', 'canonical,alias\n"Best,\r\nMason",sig\nVercel,versel\n', 2, 'canonical holds a line break'],
    ['superwhisper', JSON.stringify([{ original: 'tab\there', replacement: 'Tab' }, { original: 'versel', replacement: 'Vercel' }]), 1, 'an alias holds a line break or control character'],
  ] as const)('%s: skips the row by line and keeps the others', (format, content, line, reason) => {
    const result = importLexicon(content, format);
    expect(result.skipped).toEqual([{ line, reason: expect.stringContaining(reason) }]);
    expect(result.terms.map((t) => t.canonical)).toEqual(['Vercel']);
  });

  it('keeps a word with outer spaces or invisible characters, which the schema strips', () => {
    const result = importLexicon('word,replacement\n\u200B versel ,Vercel\u200B\n', 'wispr');
    expect(result.skipped).toEqual([]);
    expect(result.terms).toHaveLength(1);
  });
});

describe('lexicon import with a row the lexicon cannot store', () => {
  let dir: string;
  let globalPath: string;
  let savedPath: string | undefined;

  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-import-rows-')));
    globalPath = path.join(dir, 'config', 'lexicon.yaml');
    savedPath = process.env.LEXICON_PATH;
    process.env.LEXICON_PATH = globalPath;
  });

  afterEach(async () => {
    if (savedPath === undefined) delete process.env.LEXICON_PATH;
    else process.env.LEXICON_PATH = savedPath;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('writes the rest, exits 0, and the dry run said the same', async () => {
    await fs.writeFile(path.join(dir, 'replacements.plist'), plist(['Ashlr.AI', 'ashler'], ['Best,\nMason', 'sig'], ['Vercel', 'versel']));

    const preview = makeIO();
    expect(await runImport('replacements.plist', { cwd: dir, dryRun: true, json: true }, preview)).toBe(0);
    const planned = JSON.parse(preview.out) as ImportReport;

    const io = makeIO();
    expect(await runImport('replacements.plist', { cwd: dir, json: true }, io)).toBe(0);
    const done = JSON.parse(io.out) as ImportReport;

    expect(done.counts).toEqual({ total: 2, created: 2, merged: 0, skipped: 1 });
    expect(planned.counts).toEqual(done.counts);
    expect(done.skipped).toEqual([{ line: 5, reason: expect.stringContaining('line break') }]);
    const stored = (await readLexiconFile(globalPath, 'global')).lexicon.terms;
    expect(stored.map((t) => t.canonical)).toEqual(['Ashlr.AI', 'Vercel']);
  });

  it('says how many terms went in when a later term is refused at write time', async () => {
    // Each row is fine on its own; merged, the last term holds more aliases than a term may.
    const many = Array.from({ length: LIMITS.aliases + 1 }, (_, i) => `alias ${i}`);
    await fs.writeFile(path.join(dir, 'words.txt'), `Ashlr.AI: ashler\nVercel: versel\n${many.map((a) => `Big: ${a}`).join('\n')}\n`);

    const run = runImport('words.txt', { cwd: dir }, makeIO());
    await expect(run).rejects.toThrow(/The import stopped there: 2 terms before it imported, 1 from it on did not\.$/);
    const stored = (await readLexiconFile(globalPath, 'global')).lexicon.terms;
    expect(stored.map((t) => t.canonical)).toEqual(['Ashlr.AI', 'Vercel']);
  });
});
