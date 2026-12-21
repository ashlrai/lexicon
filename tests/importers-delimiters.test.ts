/**
 * Importing a dictionary a spreadsheet re-saved. Excel writes `;` between
 * cells in every locale whose decimal mark is a comma, and "Text (Tab
 * delimited)" writes tabs; the terms a user gets must be the ones in the
 * cells, whichever separator the file ended up with.
 */
import { describe, expect, it } from 'vitest';
import { exportLexicon, importLexicon } from '../src/core/index.js';
import type { Lexicon, Term } from '../src/core/index.js';

const brief = (terms: readonly Term[]): Array<Partial<Term>> =>
  terms.map(({ canonical, aliases, category, phonetic, notes }) => ({
    canonical,
    aliases,
    ...(category ? { category } : {}),
    ...(phonetic ? { phonetic } : {}),
    ...(notes ? { notes } : {}),
  }));

const LEXICON: Lexicon = {
  version: 1,
  terms: [
    { canonical: 'Ashlr.AI', aliases: ['Ashler', 'Ashlar'], category: 'brand', phonetic: 'ASH-ler' },
    { canonical: 'Doe, Jane', aliases: ['jane "jd" doe'], category: 'person' },
  ],
};

/** `csv` as a spreadsheet writes it with another separator: quoted cells stay as they are. */
function resave(csv: string, separator: string): string {
  let out = '';
  let inQuotes = false;
  for (const ch of csv) {
    if (ch === '"') inQuotes = !inQuotes;
    out += ch === ',' && !inQuotes ? separator : ch;
  }
  return out;
}

describe.each([
  ['semicolons', ';'],
  ['tabs', '\t'],
])('a CSV re-saved with %s', (_name, separator) => {
  it('lexicon CSV: detected and imported as the same terms the comma file gives', () => {
    const csv = exportLexicon(LEXICON, 'csv');
    const expected = importLexicon(csv, 'auto', { filename: 'terms.csv' });
    const got = importLexicon(resave(csv, separator), 'auto', { filename: 'terms.csv' });
    expect(got.format).toBe('csv');
    expect(got.skipped).toEqual([]);
    expect(brief(got.terms)).toEqual(brief(expected.terms));
    expect(brief(got.terms)).toEqual([
      { canonical: 'Ashlr.AI', aliases: ['Ashler', 'Ashlar'], category: 'brand', phonetic: 'ASH-ler' },
      { canonical: 'Doe, Jane', aliases: ['jane "jd" doe'], category: 'person' },
    ]);
  });

  it('Wispr Flow dictionary: detected and imported as the same pairs', () => {
    const got = importLexicon(resave(exportLexicon(LEXICON, 'wispr'), separator), 'auto', { filename: 'dictionary.csv' });
    expect(got.format).toBe('wispr');
    expect(brief(got.terms)).toEqual([
      { canonical: 'Ashlr.AI', aliases: ['Ashler', 'Ashlar'] },
      { canonical: 'Doe, Jane', aliases: ['jane "jd" doe'] },
    ]);
  });

  it('never imports the header row as a term, with the format named or detected', () => {
    const file = ['canonical', 'alias', 'category'].join(separator) + '\r\n' + ['Vercel', 'versel', 'brand'].join(separator) + '\r\n';
    for (const format of ['auto', 'csv'] as const) {
      expect(brief(importLexicon(file, format).terms)).toEqual([{ canonical: 'Vercel', aliases: ['versel'], category: 'brand' }]);
    }
  });

  it('reads a file with no header row by position', () => {
    const file = `${['Vercel', 'versel', 'brand', 'ver-SELL'].join(separator)}\n`;
    expect(brief(importLexicon(file, 'csv').terms)).toEqual([{ canonical: 'Vercel', aliases: ['versel'], category: 'brand', phonetic: 'ver-SELL' }]);
    expect(brief(importLexicon(`${['versel', 'Vercel'].join(separator)}\n`, 'wispr').terms)).toEqual([{ canonical: 'Vercel', aliases: ['versel'] }]);
  });
});

describe('a comma-separated file', () => {
  it('keeps a semicolon or a tab inside a cell as part of the value', () => {
    const got = importLexicon('canonical,alias,notes\nVercel,versel,"hosting; edge\tfunctions"\n', 'auto');
    expect(brief(got.terms)).toEqual([{ canonical: 'Vercel', aliases: ['versel'], notes: 'hosting; edge\tfunctions' }]);
  });

  it('is still comma-separated when a quoted cell in its first line holds a semicolon', () => {
    const got = importLexicon('"Doe; Jane",jane doe\n', 'csv');
    expect(brief(got.terms)).toEqual([{ canonical: 'Doe; Jane', aliases: ['jane doe'] }]);
  });

  it('takes its columns from the header names, in any order and any case, ignoring ones it does not know', () => {
    const got = importLexicon('Alias,Notes,Canonical,Owner\nversel,the host,Vercel,ops\n,,Supabase,\n', 'auto');
    expect(got.format).toBe('csv');
    expect(brief(got.terms)).toEqual([
      { canonical: 'Vercel', aliases: ['versel'], notes: 'the host' },
      { canonical: 'Supabase', aliases: [] },
    ]);
  });

  it('drops a category it does not know and keeps the row', () => {
    const got = importLexicon('canonical,alias,category\nVercel,versel,BRAND\nSupabase,soup a base,startup\n', 'csv');
    expect(brief(got.terms)).toEqual([
      { canonical: 'Vercel', aliases: ['versel'], category: 'brand' },
      { canonical: 'Supabase', aliases: ['soup a base'] },
    ]);
  });
});

describe('a Wispr Flow dictionary', () => {
  it('reads a capitalised, padded header and a word with no replacement as a plain dictionary word', () => {
    const got = importLexicon('Word , Replacement\n ashler , Ashlr.AI \nKestrel,\nQuillborne\n', 'auto');
    expect(got.format).toBe('wispr');
    expect(brief(got.terms)).toEqual([
      { canonical: 'Ashlr.AI', aliases: ['ashler'] },
      { canonical: 'Kestrel', aliases: [] },
      { canonical: 'Quillborne', aliases: [] },
    ]);
  });

  it('reports a row with nothing in it as skipped, by its line, and imports the rest', () => {
    const got = importLexicon('word,replacement\n,\nashler,Ashlr.AI\n', 'wispr');
    expect(got.skipped).toEqual([{ line: 2, reason: 'empty canonical' }]);
    expect(brief(got.terms)).toEqual([{ canonical: 'Ashlr.AI', aliases: ['ashler'] }]);
  });

  it('adds no alias for a word that is only its replacement in another case', () => {
    expect(brief(importLexicon('word,replacement\nvercel,Vercel\nversel,Vercel\n', 'wispr').terms)).toEqual([{ canonical: 'Vercel', aliases: ['versel'] }]);
  });
});

describe('Superwhisper replacements', () => {
  it('round-trips what `lexicon export superwhisper` writes, as a list or wrapped under `replacements`', () => {
    const exported = exportLexicon(LEXICON, 'superwhisper');
    const expected = [
      { canonical: 'Ashlr.AI', aliases: ['Ashler', 'Ashlar'] },
      { canonical: 'Doe, Jane', aliases: ['jane "jd" doe'] },
    ];
    expect(brief(importLexicon(exported, 'auto').terms)).toEqual(expected);
    const wrapped = importLexicon(`\uFEFF{"replacements": ${exported}}`, 'auto');
    expect(wrapped.format).toBe('superwhisper');
    expect(brief(wrapped.terms)).toEqual(expected);
  });

  it('says why each entry it cannot use was skipped, by its position, and imports the rest', () => {
    const got = importLexicon(
      JSON.stringify([{ original: 'versel', replacement: 'Vercel' }, 3, { original: 5, replacement: 'Supabase' }, { original: ' ', replacement: 'Neon' }, { original: 'q' }]),
      'superwhisper',
    );
    expect(brief(got.terms)).toEqual([{ canonical: 'Vercel', aliases: ['versel'] }]);
    expect(got.skipped).toEqual([
      { line: 2, reason: 'entry is not an object' },
      { line: 3, reason: 'entry has no string `original`' },
      { line: 4, reason: 'empty `original`' },
      { line: 5, reason: 'empty canonical' },
    ]);
  });

  it('refuses JSON that is not a replacements list, naming the shape it expects', () => {
    expect(() => importLexicon('{"words": []}', 'superwhisper')).toThrow(/expected a JSON array of \{ original, replacement \}/);
    expect(() => importLexicon('[{"original": "a",]', 'superwhisper')).toThrow(/superwhisper: invalid JSON/);
  });
});
