import { describe, expect, it } from 'vitest';
import { LexiconSchema, TermSchema, UNENCODABLE_NOTE, findUnencodableChar, parseLexicon } from '../src/core/schema.js';

// An unpaired HIGH surrogate (U+D800 to U+DBFF) inside a term: one that no
// low surrogate completes, so it sits mid-word or before another unit rather
// than only at the end. Validation must reject the term and the error must
// identify the offending code unit safely: the `U+XXXX` label names the real
// code unit, and neither the label nor the term name in the message ever
// carries the raw surrogate, which could not be written back to a file.
const reason = (unit: string) => `must not contain ${unit} (${UNENCODABLE_NOTE})`;
const hasRawSurrogate = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

function issuesOf(result: ReturnType<typeof TermSchema.safeParse>) {
  expect(result.success).toBe(false);
  if (result.success) throw new Error('Expected the term to be rejected');
  return result.error.issues;
}

describe('unpaired high surrogate in a term', () => {
  it.each([
    ['mid-word before a letter', 'Kuber\uD800nett', 'U+D800', 'Kuber\\uD800nett'],
    ['before another high surrogate', 'Post\uDBFF\uD83Dgres', 'U+DBFF', 'Post\\uDBFF\\uD83Dgres'],
    ['after a valid pair', 'Db\u{1F4C1}\uD83D', 'U+D83D', 'Db\u{1F4C1}\\uD83D'],
  ])('TermSchema rejects a canonical with one %s and names the unit', (_d, canonical, unit, shown) => {
    expect(findUnencodableChar(canonical)).toBe(unit);

    const issues = issuesOf(TermSchema.safeParse({ canonical }));
    expect(issues.map(({ path, message }) => ({ path, message }))).toEqual([
      { path: ['canonical'], message: `${reason(unit)} in term "${shown}"` },
    ]);
    expect(hasRawSurrogate(issues[0].message)).toBe(false);
  });

  it('rejects a term whose alias holds one, at the alias index, through parseLexicon', () => {
    let message = '';
    try {
      parseLexicon({ terms: [{ canonical: 'Ashlr.AI', aliases: ['fine', 'Ash\uD800ler'] }] });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      message = error.message;
    }

    expect(message).toBe(
      `Invalid lexicon:\n  - terms[0].aliases[1]: ${reason('U+D800')} in term "Ashlr.AI"`,
    );
    // The offending unit is identified by its U+XXXX label; the raw surrogate
    // never reaches the diagnostic, so it cannot be copied into a log or file.
    expect(message).toContain('U+D800');
    expect(hasRawSurrogate(message)).toBe(false);
  });

  it('rejects a term whose canonical holds one through LexiconSchema at the nested path', () => {
    const result = LexiconSchema.safeParse({ terms: [{ canonical: 'Ok' }, { canonical: 'Ash\uDBFFlr' }] });

    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected the term to be rejected');
    expect(result.error.issues.map(({ path, message }) => ({ path, message }))).toEqual([
      { path: ['terms', 1, 'canonical'], message: `${reason('U+DBFF')} in term "Ash\\uDBFFlr"` },
    ]);
  });

  it('still accepts the same units once a low surrogate completes each pair', () => {
    const lex = parseLexicon({
      terms: [{ canonical: 'Rocket', aliases: ['Kuber\uD800\uDC00nett', 'Db\u{1F4C1}\uD83D\uDE00'] }],
    });

    expect(lex.terms[0].aliases).toEqual(['Kuber\u{10000}nett', 'Db\u{1F4C1}\u{1F600}']);
  });
});
