/**
 * Two parts of the import pipeline every `lexicon import` goes through:
 * mergeRows (rows of any format become one term per canonical) and the
 * espanso parser's account of the entries it leaves out. Core tests: the
 * modules are imported directly.
 */
import { describe, expect, it } from 'vitest';
import { detectImportFormat, importLexicon, mergeRows, parseEspansoImport } from '../src/core/importers/index.js';
import type { ImportRow } from '../src/core/importers/index.js';
import { exportLexiconWithNotes } from '../src/core/exporters/index.js';

describe('mergeRows', () => {
  const row = (line: number, term: ImportRow['term']): ImportRow => ({ line, term });

  it('gives one term per canonical whatever its case; the first spelling wins', () => {
    const { terms, skipped } = mergeRows([
      row(1, { canonical: 'Ashlr', aliases: ['ashler'] }),
      row(2, { canonical: 'ASHLR', aliases: ['ashlar'] }),
      row(3, { canonical: ' ashlr ', aliases: ['ashlur'] }),
    ]);
    expect(skipped).toEqual([]);
    expect(terms).toEqual([{ canonical: 'Ashlr', aliases: ['ashler', 'ashlar', 'ashlur'], source: 'import' }]);
  });

  it('trims aliases and drops blanks, repeats and the canonical itself', () => {
    const { terms } = mergeRows([
      row(1, { canonical: 'Vercel', aliases: [' versel ', '', 'VERSEL', 'vercel', 'ver cell'] }),
      row(2, { canonical: 'Vercel', aliases: ['Ver Cell', 'versal'] }),
    ]);
    expect(terms[0].aliases).toEqual(['versel', 'ver cell', 'versal']);
  });

  it('keeps the first non-empty value of each optional field', () => {
    const { terms } = mergeRows([
      row(1, { canonical: 'Locus', aliases: [] }),
      row(2, { canonical: 'Locus', aliases: [], category: 'product', phonetic: 'LOH-kus', notes: 'the memory layer', caseSensitive: true }),
      row(3, { canonical: 'Locus', aliases: [], category: 'brand', phonetic: 'other', notes: 'other', caseSensitive: false }),
    ]);
    expect(terms).toEqual([
      { canonical: 'Locus', aliases: [], source: 'import', category: 'product', phonetic: 'LOH-kus', notes: 'the memory layer', caseSensitive: true },
    ]);
  });

  it('unions never and context words without repeating one in another case', () => {
    const { terms } = mergeRows([
      row(1, { canonical: 'Ashlr', aliases: [], never: ['ash', 'Ash'], context: ['fleet'] }),
      row(2, { canonical: 'Ashlr', aliases: [], never: ['ASH', 'ashley'], context: ['Fleet', 'product', 'PRODUCT'] }),
    ]);
    expect(terms[0].never).toEqual(['ash', 'ashley']);
    expect(terms[0].context).toEqual(['fleet', 'product']);
  });

  it('a term without never or context words gets no empty list', () => {
    const { terms } = mergeRows([row(1, { canonical: 'Ashlr', aliases: ['ashler'], never: [], context: [] })]);
    expect(terms[0]).not.toHaveProperty('never');
    expect(terms[0]).not.toHaveProperty('context');
  });

  it('skips a row with a blank canonical, by line, and keeps the rest', () => {
    const { terms, skipped } = mergeRows([row(4, { canonical: '   ', aliases: ['x'] }), row(5, { canonical: 'Neon', aliases: ['knee on'] })]);
    expect(skipped).toEqual([{ line: 4, reason: 'empty canonical' }]);
    expect(terms.map((t) => t.canonical)).toEqual(['Neon']);
  });

  it('stamps the source: the caller\'s, else the row\'s own, else import', () => {
    const rows = [row(1, { canonical: 'A', aliases: [], source: 'pack' }), row(2, { canonical: 'B', aliases: [] })];
    expect(mergeRows(rows).terms.map((t) => t.source)).toEqual(['pack', 'import']);
    expect(mergeRows(rows, 'user').terms.map((t) => t.source)).toEqual(['user', 'user']);
  });

  it('a lexicon file that defines a canonical twice imports as one merged term', () => {
    const file = JSON.stringify({
      version: 1,
      terms: [
        { canonical: 'Ashlr', aliases: ['ashler'], never: ['ash'] },
        { canonical: 'ashlr', aliases: ['ashlar', 'Ashler'], never: ['Ash', 'ashley'], context: ['fleet'] },
      ],
    });
    const { terms, format } = importLexicon(file, 'auto');
    expect(format).toBe('json');
    expect(terms).toHaveLength(1);
    expect(terms[0]).toMatchObject({ canonical: 'Ashlr', aliases: ['ashler', 'ashlar'], never: ['ash', 'ashley'], context: ['fleet'] });
  });
});

describe('espanso import', () => {
  const FILE = [
    '# my espanso matches', //                  1
    'matches:', //                              2
    '  - trigger: ":ashler"', //                3
    '    replace: Ashlr',
    '  - just a string', //                     5
    '  - trigger: 42', //                       6
    '    replace: X',
    '  - triggers: nope', //                    8
    '    replace: Y',
    '  - trigger: ":a"', //                    10
    '    replace: 7',
    '  - trigger: ";:"', //                    12
    '    replace: Z',
    '  - triggers: [":versel", ";ver cell"]', // 14
    '    replace: Vercel',
    '  - regex: "a+"', //                      16
    '    replace: W',
    '  - trigger: ":sig"', //                  18
    '    replace: "Best,\\nMason"',
    '  - trigger: ":now"', //                  20
    '    replace: "{{t}}"',
    '    vars: [{ name: t, type: date }]',
    '  -', //                                  23
    '',
  ].join('\n');

  it('takes each trigger as an alias of its replacement, without the : or ; prefix', () => {
    expect(parseEspansoImport(FILE).rows).toEqual([
      { line: 3, term: { canonical: 'Ashlr', aliases: ['ashler'] } },
      { line: 14, term: { canonical: 'Vercel', aliases: ['versel', 'ver cell'] } },
    ]);
  });

  it('reports every entry it leaves out at that entry\'s own line, with the reason', () => {
    expect(parseEspansoImport(FILE).skipped).toEqual([
      { line: 5, reason: 'match is not a mapping' },
      { line: 6, reason: 'trigger is not a string (quote it in the YAML)' },
      { line: 8, reason: 'trigger is not a string (quote it in the YAML)' },
      { line: 10, reason: 'match has no string `replace`' },
      { line: 12, reason: 'trigger is empty once its ":" or ";" prefix is removed' },
      { line: 16, reason: 'match has no trigger (regex matches are skipped)' },
      { line: 18, reason: 'multi-line replace (template, not a word)' },
      { line: 20, reason: 'match uses vars (template, not a word)' },
      { line: 23, reason: 'match is not a mapping' },
    ]);
  });

  it('reads the same lines from a CRLF file with a BOM', () => {
    const windows = `﻿${FILE.replace(/\n/g, '\r\n')}`;
    const { rows, skipped } = parseEspansoImport(windows);
    expect(rows.map((r) => r.line)).toEqual([3, 14]);
    expect(skipped.map((s) => s.line)).toEqual([5, 6, 8, 10, 12, 16, 18, 20, 23]);
  });

  // Catches: espanso types `\{\{` as `{{` (its escape, and what `lexicon
  // export espanso` writes for a name holding one), but the body was imported
  // as written, so the name came back with the backslashes in it.
  it('imports the replacement as espanso types it: an escaped {{ is a brace pair', () => {
    const file = ['matches:', '  - trigger: "handle bars"', '    replace: "\\\\{\\\\{name\\\\}\\\\}"', '  - trigger: "jinja"', "    replace: '{\\{\\{ x }}'", ''].join('\n');
    expect(parseEspansoImport(file)).toEqual({
      rows: [
        { line: 2, term: { canonical: '{{name}}', aliases: ['handle bars'] } },
        { line: 4, term: { canonical: '{{{ x }}', aliases: ['jinja'] } },
      ],
      skipped: [],
    });
  });

  it('skips a replacement that injects a {{variable}}, with or without a vars list', () => {
    const file = ['matches:', '  - trigger: ":clip"', '    replace: "{{clipboard}}"', '  - trigger: ":hi"', '    replace: "Hello {{ form1.name }}"', '  - trigger: ":b"', '    replace: "{ braces } and {{ not a var }}"', ''].join('\n');
    const { rows, skipped } = parseEspansoImport(file);
    expect(rows).toEqual([{ line: 6, term: { canonical: '{ braces } and {{ not a var }}', aliases: ['b'] } }]);
    expect(skipped).toEqual([
      { line: 2, reason: 'replace injects a {{variable}} (template, not a word)' },
      { line: 4, reason: 'replace injects a {{variable}} (template, not a word)' },
    ]);
  });

  it('reads back every pair `lexicon export espanso` writes, braces and YAML keywords included', () => {
    const terms = [
      { canonical: '{{name}}', aliases: ['handle bars'] },
      { canonical: 'a {{{b}}} c', aliases: ['triple'] },
      { canonical: '{x} }}', aliases: ['single'] },
      { canonical: 'yes', aliases: ['no', 'null', '~', '1:20'] },
      { canonical: 'O\'Brien "Bob"', aliases: ['o brian', 'back\\slash'] },
      { canonical: 'Ashlr.AI', aliases: ['Ashler', 'ash ler'] },
    ];
    const exported = exportLexiconWithNotes({ version: 1, terms }, 'espanso');
    expect(exported.notes).toEqual([]);
    const back = importLexicon(exported.text, 'auto');
    expect(back.format).toBe('espanso');
    expect(back.skipped).toEqual([]);
    expect(back.terms.map((t) => ({ canonical: t.canonical, aliases: t.aliases }))).toEqual(terms);
  });

  it('an empty matches list is an empty import; a file without the list is an error', () => {
    expect(importLexicon('matches: []\n', 'auto')).toEqual({ terms: [], format: 'espanso', skipped: [] });
    expect(() => parseEspansoImport('matches:\n')).toThrow(/expected a top-level `matches:` list/);
    expect(() => parseEspansoImport('global_vars: []\n')).toThrow(/expected a top-level `matches:` list/);
  });

  it('is detected by its matches: key, block or flow, with or without a comment', () => {
    expect(detectImportFormat('matches:\n  - trigger: ":a"\n    replace: Alpha\n')).toBe('espanso');
    expect(detectImportFormat('# espanso\r\nmatches: # words\r\n  - trigger: ":a"\r\n    replace: Alpha\r\n')).toBe('espanso');
    expect(detectImportFormat('matches: [{ trigger: ":a", replace: Alpha }]\n')).toBe('espanso');
  });

  it('a plain-text dictionary with a term named "matches" is still plain text', () => {
    const { format, terms } = importLexicon('Ashlr: ashler\nmatches: maches, matchs\n', 'auto');
    expect(format).toBe('text');
    expect(terms.map((t) => [t.canonical, t.aliases])).toEqual([
      ['Ashlr', ['ashler']],
      ['matches', ['maches', 'matchs']],
    ]);
  });
});
