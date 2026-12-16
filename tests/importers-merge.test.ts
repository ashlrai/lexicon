/**
 * How an import collapses its rows into terms (importLexicon's merge, public
 * as `mergeRows`): one term per canonical compared as the store compares
 * spellings, lists unioned, scalar fields first-wins. The preview of
 * `lexicon import --dry-run` is built from this merge alone, so it must agree
 * with what the real import writes; the last case checks both against a real
 * lexicon file.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { importLexicon, mergeRows } from '../src/core/importers/index.js';
import { readLexiconFile } from '../src/core/index.js';
import { runImport } from '../src/cli/cmd-import.js';
import { cpuMs, makeIO } from './helpers.js';

const NFC = 'Café';
const NFD = 'Café';

describe('import row merge', () => {
  // Catches: rows were keyed by toLowerCase alone, so `Café` precomposed and
  // `Cafe` plus U+0301 (one canonical to the store) came out as two terms,
  // and an alias that only re-spelled the canonical in the other form stayed.
  it('collapses rows whose canonicals differ only in case or Unicode composition', () => {
    const csv = `word,replacement\nkafay,${NFC}\nkafey,${NFD}\n${NFD.toLowerCase()},${NFC.toUpperCase()}\nKAFAY,${NFC}\n`;
    const result = importLexicon(csv, 'wispr');
    expect(result.terms).toEqual([{ canonical: NFC, aliases: ['kafay', 'kafey'], source: 'import' }]);
    expect(result.skipped).toEqual([]);
  });

  it('keeps the first spelling of the canonical and of each alias, in file order', () => {
    const csv = 'word,replacement\nAshler,Ashlr.AI\nashlar,ashlr.ai\nASHLER,ASHLR.AI\nAshley AI,Ashlr.AI\n';
    expect(importLexicon(csv, 'wispr').terms).toEqual([
      { canonical: 'Ashlr.AI', aliases: ['Ashler', 'ashlar', 'Ashley AI'], source: 'import' },
    ]);
  });

  it('unions never and context words and keeps the first value of every other field', () => {
    const backup = JSON.stringify({
      version: 1,
      terms: [
        { canonical: 'Ashlr.AI', aliases: ['ashler'], never: ['Ashley'], context: ['repo'], caseSensitive: true, phonetic: 'ASH-ler', notes: 'the company' },
        { canonical: 'ashlr.ai', aliases: ['ASHLER', 'ashlar'], never: ['ashley', 'Ashleigh'], context: ['Repo', 'deploy'], caseSensitive: false, phonetic: 'ASH-lar', category: 'brand', notes: 'other note' },
      ],
    });
    expect(importLexicon(backup, 'json').terms).toEqual([
      {
        canonical: 'Ashlr.AI',
        aliases: ['ashler', 'ashlar'],
        source: 'import',
        never: ['Ashley', 'Ashleigh'],
        context: ['repo', 'deploy'],
        caseSensitive: true,
        phonetic: 'ASH-ler',
        category: 'brand',
        notes: 'the company',
      },
    ]);
  });

  it('dedupes never and context words within one row too, under the same comparison', () => {
    const backup = JSON.stringify({ version: 1, terms: [{ canonical: NFC, aliases: [], never: ['kafe', 'KAFE'], context: [NFC.toLowerCase(), NFD.toLowerCase()] }] });
    const [term] = importLexicon(backup, 'json').terms;
    expect(term.never).toEqual(['kafe']);
    expect(term.context).toEqual([NFC.toLowerCase()]);
  });

  it('reports a blank canonical by its line and takes the source given over the row\'s own', () => {
    const merged = mergeRows(
      [
        { line: 1, term: { canonical: '  ', aliases: ['orphan'] } },
        { line: 2, term: { canonical: 'Supabase', aliases: ['super base', ' '], source: 'user' } },
      ],
      'import:contacts',
    );
    expect(merged).toEqual({ terms: [{ canonical: 'Supabase', aliases: ['super base'], source: 'import:contacts' }], skipped: [{ line: 1, reason: 'empty canonical' }] });
    expect(mergeRows([{ line: 1, term: { canonical: 'Supabase', aliases: [], source: 'user' } }]).terms[0].source).toBe('user');
  });

  it('stays linear for a file that maps many rows to one canonical', () => {
    const rows = Array.from({ length: 20_000 }, (_, i) => ({ line: i + 1, term: { canonical: i % 2 ? 'Ashlr.AI' : 'ashlr.ai', aliases: [`alias${i}`] } }));
    let terms: ReturnType<typeof mergeRows>['terms'] = [];
    // Rebuilding the alias list per row is quadratic here: seconds, not milliseconds.
    expect(cpuMs(() => ({ terms } = mergeRows(rows)))).toBeLessThan(1000);
    expect(terms).toHaveLength(1);
    expect(terms[0].aliases).toHaveLength(20_000);
  });
});

describe('lexicon import: preview and write agree on a real file', () => {
  let dir: string;
  let globalPath: string;
  let savedPath: string | undefined;

  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-import-merge-')));
    globalPath = path.join(dir, 'lexicon.yaml');
    savedPath = process.env.LEXICON_PATH;
    process.env.LEXICON_PATH = globalPath;
  });

  afterEach(async () => {
    if (savedPath === undefined) delete process.env.LEXICON_PATH;
    else process.env.LEXICON_PATH = savedPath;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // Catches: the dry run listed `Café` twice as two new terms ("would have
  // imported 2 terms (2 new ...)") while the real import wrote one.
  it('counts one term for one canonical written two ways, in the dry run and the write', async () => {
    const csv = `word,replacement\nkafay,${NFC}\nkafey,${NFD}\n`;
    const read = async (): Promise<string> => csv;

    const preview = makeIO();
    expect(await runImport('words.csv', { cwd: dir, dryRun: true, json: true }, preview, read)).toBe(0);
    const planned = JSON.parse(preview.out) as { counts: { total: number; created: number }; terms: { canonical: string; aliases: string[] }[] };
    expect(planned.counts).toMatchObject({ total: 1, created: 1 });
    expect(planned.terms).toEqual([expect.objectContaining({ canonical: NFC, aliases: ['kafay', 'kafey'] })]);
    await expect(fs.stat(globalPath)).rejects.toThrow();

    const write = makeIO();
    expect(await runImport('words.csv', { cwd: dir, json: true }, write, read)).toBe(0);
    expect((JSON.parse(write.out) as { counts: unknown }).counts).toMatchObject({ total: 1, created: 1, merged: 0 });
    const file = await readLexiconFile(globalPath, 'global');
    expect(file.lexicon.terms.map((t) => [t.canonical, t.aliases])).toEqual([[NFC, ['kafay', 'kafey']]]);
  });
});
