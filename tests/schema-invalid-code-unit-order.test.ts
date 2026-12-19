import { describe, expect, it } from 'vitest';
import { findUnencodableChar, LexiconSchema, TermSchema, UNENCODABLE_NOTE, parseLexicon } from '../src/core/schema.js';

const invalid = [
  ['U+FFFE', '\uFFFE'],
  ['U+FFFF', '\uFFFF'],
  ['U+D800', '\uD800'],
  ['U+DC00', '\uDC00'],
] as const;

describe('multiple unencodable code units', () => {
  it('reports an unpaired high surrogate as U+D800 in a standalone term canonical', () => {
    const canonical = '\uD800';
    const reason = `must not contain U+D800 (${UNENCODABLE_NOTE})`;

    expect(findUnencodableChar(canonical)).toBe('U+D800');

    const termResult = TermSchema.safeParse({ canonical });
    expect(termResult.success).toBe(false);
    if (termResult.success) throw new Error('Expected the canonical to be rejected');
    expect(termResult.error.issues.map(({ path, message }) => ({ path, message }))).toEqual([
      { path: ['canonical'], message: `${reason} in term "\\uD800"` },
    ]);

    const lexiconInput = { terms: [{ canonical }] };
    const lexiconResult = LexiconSchema.safeParse(lexiconInput);
    expect(lexiconResult.success).toBe(false);
    if (lexiconResult.success) throw new Error('Expected the lexicon to be rejected');
    expect(lexiconResult.error.issues.map(({ path, message }) => ({ path, message }))).toEqual([
      { path: ['terms', 0, 'canonical'], message: `${reason} in term "\\uD800"` },
    ]);

    expect(() => parseLexicon(lexiconInput)).toThrow(
      `Invalid lexicon:\n  - terms[0].canonical: ${reason} in term "\\uD800"`,
    );
  });

  it('reports the first invalid unit in input order across term and settings fields', () => {
    for (const [firstName, first] of invalid) {
      for (const [secondName, second] of invalid) {
        // Separators prevent adjacent high and low surrogates from forming a valid pair.
        // A valid pair before the errors must not be mistaken for an invalid unit.
        const value = `start 🚀 ${first} middle ${second} end`;
        const label = `${firstName} before ${secondName}`;
        expect(findUnencodableChar(value), label).toBe(firstName);
        const input = { terms: [{ canonical: 'Example', aliases: [value] }], settings: { protectedWords: [value] } };
        const result = LexiconSchema.safeParse(input);
        expect(result.success, label).toBe(false);
        if (result.success) throw new Error(`Expected rejection: ${label}`);
        expect(result.error.issues, label).toMatchObject([
          { path: ['terms', 0, 'aliases', 0], message: `must not contain ${firstName} (${UNENCODABLE_NOTE}) in term "Example"` },
          { path: ['settings', 'protectedWords', 0], message: `must not contain ${firstName} (${UNENCODABLE_NOTE})` },
        ]);
        expect(() => parseLexicon(input), label).toThrow(`must not contain ${firstName} (${UNENCODABLE_NOTE})`);
      }
    }
  });
});
