import { describe, expect, it } from 'vitest';
import {
  aliasPairs,
  canonicalList,
  csvField,
  csvTextField,
  isFormulaCell,
  joinAliasList,
  listItem,
  mdCell,
  quotedNames,
  sharedTriggerNote,
  sortByImportance,
  uniqueTriggers,
  xmlEscape,
} from '../src/core/exporters/shared.js';
import type { Lexicon, Term } from '../src/core/types.js';

const term = (canonical: string, aliases: string[] = [], extra: Partial<Term> = {}): Term =>
  ({ canonical, aliases, ...extra }) as Term;
const lex = (terms: Term[]): Lexicon => ({ version: 1, terms }) as unknown as Lexicon;

describe('CSV escaping', () => {
  it('csvField quotes only when needed and doubles quotes', () => {
    expect(csvField('plain')).toBe('plain');
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField('l1\nl2')).toBe('"l1\nl2"');
  });
  it('flags every spreadsheet formula starter, including after spaces', () => {
    for (const v of ['=1+1', '+1', '-1', '@SUM(A1)', '\tx', '\rx', ' =HYPERLINK("x")', '  @x']) expect(isFormulaCell(v)).toBe(true);
    for (const v of ['Ashlr.AI', 'a=b', '', ' plain', 'x-1']) expect(isFormulaCell(v)).toBe(false);
  });
  it('csvTextField defuses a formula with a leading apostrophe and leaves other cells alone', () => {
    expect(csvTextField('=cmd|calc')).toBe(`"'=cmd|calc"`);
    expect(csvTextField('=a,"b"')).toBe(`"'=a,""b"""`);
    expect(csvTextField('ok')).toBe('ok');
    expect(csvTextField('a,b')).toBe('"a,b"');
  });
});

describe('escaping for other formats', () => {
  it('xmlEscape handles all five predefined entities, ampersand first', () => {
    expect(xmlEscape(`<a href="x">Tom & 'Jerry'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;Tom &amp; &apos;Jerry&apos;&lt;/a&gt;');
    expect(xmlEscape('&amp;')).toBe('&amp;amp;');
  });
  it('mdCell escapes pipes and flattens every kind of line break', () => {
    expect(mdCell('a|b')).toBe('a\\|b');
    expect(mdCell('a\r\nb\nc\rd e f\u0085g')).toBe('a b c d e f g');
  });
  it('mdCell keeps a pipe after a backslash in one cell using a zero-width space', () => {
    expect(mdCell('a\\|b')).toBe('a\\​\\|b');
  });
  it('alias lists quote only items with a comma or a leading quote', () => {
    expect(joinAliasList(['Ashler', 'Ashlar'])).toBe('Ashler, Ashlar');
    expect(joinAliasList(['a,b', '"q"', 'x'])).toBe('"a,b", """q""", x');
    expect(listItem('plain')).toBe('plain');
    expect(listItem('a,b')).toBe('"a,b"');
    expect(listItem(' "x')).toBe('" ""x"');
  });
  it('quotedNames caps the list and says how many more', () => {
    expect(quotedNames([])).toBe('');
    expect(quotedNames(['A'])).toBe('"A"');
    expect(quotedNames(['A', 'B', 'C'])).toBe('"A", "B" and "C"');
    expect(quotedNames(['A', 'B', 'C', 'D'], 2)).toBe('"A", "B" and 2 more');
  });
});

describe('alias pairs and canonical lists', () => {
  it('aliasPairs trims, NFC-normalizes and drops blanks and duplicates per term', () => {
    const decomposed = 'Café';
    const pairs = aliasPairs(lex([term(decomposed, ['  Kafe ', 'Kafe', '', '   ', decomposed]), term('NoAliases')]));
    expect(pairs.map((p) => [p.alias, p.canonical])).toEqual([
      ['Kafe', 'Café'],
      ['Café', 'Café'],
    ]);
  });
  it('canonicalList writes a name once even in two Unicode forms', () => {
    const out = canonicalList([term('Café'), term('Café'), term('Other')]);
    expect(out.map((o) => o.canonical)).toEqual(['Café', 'Other']);
  });
});

describe('ordering and shared triggers', () => {
  it('sortByImportance: hits, then proper-noun category, then A to Z', () => {
    const sorted = sortByImportance([
      term('zeta', [], { category: 'brand' }),
      term('alpha', [], { category: 'other' }),
      term('beta', [], { category: 'other', hits: 5 }),
      term('gamma', [], { category: 'person' }),
    ]).map((t) => t.canonical);
    expect(sorted).toEqual(['beta', 'gamma', 'zeta', 'alpha']);
  });
  it('uniqueTriggers keeps a shared alias for the more important term regardless of file order', () => {
    const low = term('Low', ['shared', 'only-low']);
    const high = term('High', ['shared'], { hits: 9 });
    const pairs = aliasPairs(lex([low, high]));
    const { kept, dropped } = uniqueTriggers(pairs);
    expect(kept.map((p) => `${p.alias}->${p.canonical}`)).toEqual(['only-low->Low', 'shared->High']);
    expect(dropped.map((p) => `${p.alias}->${p.canonical}`)).toEqual(['shared->Low']);
  });
  it('uniqueTriggers honors a custom key (case-insensitive triggers)', () => {
    const pairs = aliasPairs(lex([term('A', ['Foo']), term('B', ['foo'])]));
    const { kept, dropped } = uniqueTriggers(pairs, (a) => a.toLowerCase());
    expect(kept).toHaveLength(1);
    expect(dropped).toHaveLength(1);
  });
  it('sharedTriggerNote is silent with nothing dropped and pluralizes otherwise', () => {
    expect(sharedTriggerNote([], 'trigger')).toBeUndefined();
    const pairs = aliasPairs(lex([term('A', ['x'])]));
    expect(sharedTriggerNote(pairs, 'trigger')).toContain('left out 1 trigger another');
    expect(sharedTriggerNote([...pairs, ...pairs], 'trigger')).toContain('left out 2 triggers');
  });
});
