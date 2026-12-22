/**
 * Three behaviors a real user hits, pinned by what they see:
 * - a dictated prompt with one correction per line (no final period) gets
 *   every correction flagged, not just the first;
 * - a CSV with an `aliases` column (several per cell) imports them, not silently none;
 * - `lexicon pending` marks a correction known when only the Unicode form differs.
 */
import { describe, expect, it } from 'vitest';
import { importLexicon } from '../src/core/index.js';
import { alreadyKnown } from '../src/core/pending.js';
import { parseCorrections } from '../src/hooks/user-prompt-submit.js';

describe('parseCorrections: one correction per line', () => {
  it('finds a correction on every line, with or without a final period', () => {
    const found = parseCorrections("it's Vercel not versel\nit's Supabase not super base");
    expect(found.map((c) => c.meant)).toEqual(['Vercel', 'Supabase']);
    expect(parseCorrections("it's Vercel not versel\r\n\r\nit's Supabase not super base\n").map((c) => c.meant)).toEqual([
      'Vercel',
      'Supabase',
    ]);
  });

  it('still reads one correction wrapped over two lines as one', () => {
    expect(parseCorrections("it's Vercel\nnot versel").map((c) => c.meant)).toEqual(['Vercel']);
  });
});

describe('CSV import: aliases column', () => {
  it('splits several aliases in one cell on ; or |, alongside an alias column', () => {
    const { terms, skipped } = importLexicon('canonical,aliases,category\nAshlr.AI,"ashler; ashlar|ash ler",brand\n', 'csv');
    expect(skipped).toEqual([]);
    expect(terms).toHaveLength(1);
    expect(terms[0]?.aliases).toEqual(['ashler', 'ashlar', 'ash ler']);
    expect(terms[0]?.category).toBe('brand');
  });

  it('keeps the singular alias column working', () => {
    expect(importLexicon('canonical,alias\nAshlr.AI,ashler\n', 'csv').terms[0]?.aliases).toEqual(['ashler']);
  });
});

describe('alreadyKnown', () => {
  const lexicon = { version: 1 as const, terms: [{ canonical: 'Café', aliases: ['Cafay'] }] };
  it('treats NFC and NFD spellings, and case, as the same', () => {
    expect(alreadyKnown(lexicon, 'cafay', 'Cafe\u0301')).toBe(true);
    expect(alreadyKnown(lexicon, 'Cafe\u0301', 'CAFÉ')).toBe(true);
    expect(alreadyKnown(lexicon, 'kafe', 'Café')).toBe(false);
  });
});
