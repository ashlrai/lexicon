import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { TermSchema, UNENCODABLE_NOTE, parseLexicon } from '../src/core/schema.js';

// An unpaired LOW surrogate (U+DC00..U+DFFF): one with no high surrogate in
// front of it. The diagnostic must write it as a literal `\uXXXX`, never raw.
const LOW: ReadonlyArray<readonly [string, string, string, string]> = [
  ['the first low surrogate', 'Ro\uDC00cket', 'U+DC00', 'Ro\\uDC00cket'],
  ['the last low surrogate', 'Ro\uDFFFcket', 'U+DFFF', 'Ro\\uDFFFcket'],
  ['a trailing low surrogate', 'Rocket\uDD00', 'U+DD00', 'Rocket\\uDD00'],
  ['a low surrogate after a valid pair', '\u{1F680}\uDC00', 'U+DC00', '\u{1F680}\\uDC00'],
  ['a low surrogate after a lone high one', '\uD800x\uDC00', 'U+D800', '\\uD800x\\uDC00'],
];

describe('unpaired low surrogate in a diagnostic', () => {
  it.each(LOW)('canonical: %s is written as a \\uXXXX escape', (_d, canonical, unit, shown) => {
    const result = TermSchema.safeParse({ canonical });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected rejection');
    expect(result.error.issues.map(({ path, message }) => ({ path, message }))).toEqual([
      { path: ['canonical'], message: `must not contain ${unit} (${UNENCODABLE_NOTE}) in term "${shown}"` },
    ]);
  });

  it.each(['aliases', 'never'] as const)('%s entry is reported at its index', (field) => {
    const result = TermSchema.safeParse({ canonical: 'Rocket', [field]: ['fine', 'bad\uDC01'] });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected rejection');
    expect(result.error.issues[0].path).toEqual([field, 1]);
    expect(result.error.issues[0].message).toBe(`must not contain U+DC01 (${UNENCODABLE_NOTE}) in term "Rocket"`);
  });

  it.each(['notes', 'phonetic'] as const)('%s text is reported with the escape', (field) => {
    const result = TermSchema.safeParse({ canonical: 'Rocket', [field]: 'x\uDEAD' });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected rejection');
    expect(result.error.issues[0].path).toEqual([field]);
    expect(result.error.issues[0].message).toContain('U+DEAD');
  });

  it('names the unpaired U+DFFF decoded from an eight-digit YAML escape in settings', () => {
    const input = parseYaml('settings:\n  protectedWords: ["\\U000103FF", "\\U0000DFFF"]\n');

    expect(() => parseLexicon(input)).toThrow(new Error(
      `Invalid lexicon:\n  - settings.protectedWords[1]: must not contain U+DFFF (${UNENCODABLE_NOTE})`,
    ));
  });

  it('parseLexicon message holds the literal backslash escape and no raw surrogate', () => {
    let message = '';
    try {
      parseLexicon({ terms: [{ canonical: 'Ro\uDC00cket' }] });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('in term "Ro\\uDC00cket"');
    expect(message).not.toMatch(/[\uD800-\uDFFF]/);
  });
});

describe('unpaired low surrogate in a long term name', () => {
  const fail = (term: object) => {
    const result = TermSchema.safeParse(term);
    if (result.success) throw new Error('Expected rejection');
    return result.error.issues.map(({ path, message }) => ({ path, message }));
  };

  it('keeps the offending unit in the message when the name is cut before it', () => {
    const [issue] = fail({ canonical: `${'A'.repeat(50)}\uDC00` });
    expect(issue.message).toBe(`must not contain U+DC00 (${UNENCODABLE_NOTE}) in term "${'A'.repeat(39)}\u2026"`);
  });

  it('names the unit in the leading clause even when the cut lands inside its escape', () => {
    const [issue] = fail({ canonical: `${'A'.repeat(36)}\uDC00\uDC01` });
    expect(issue.message).toMatch(/^must not contain U\+DC00 \(/);
    expect(issue.message).not.toMatch(/[\uD800-\uDFFF]/);
  });

  it('reports every field holding a low surrogate, each with the same short name', () => {
    const issues = fail({ canonical: `${'A'.repeat(50)}\uDC00`, aliases: ['a\uDC01'], notes: 'n\uDC02' });
    expect(issues.map((i) => i.path)).toEqual([['canonical'], ['aliases', 0], ['notes']]);
    expect(issues.map((i) => /U\+DC0\d/.exec(i.message)?.[0])).toEqual(['U+DC00', 'U+DC01', 'U+DC02']);
    expect(new Set(issues.map((i) => /in term "(.*)"$/.exec(i.message)?.[1])).size).toBe(1);
  });
});
