import { describe, expect, it } from 'vitest';
import {
  LexiconSchema,
  TermSchema,
  UNENCODABLE_NOTE,
  findUnencodableChar,
  parseLexicon,
} from '../src/core/schema.js';

const FFFF = '\uFFFF';
const FFFE = '\uFFFE';
const reason = `must not contain U+FFFF (${UNENCODABLE_NOTE})`;

// docs/CONTRACT.md: a term holding U+FFFF is refused, the diagnostic names the
// offending code point as text ("U+FFFF", never the raw unit) and shows the
// term with the unit escaped (\uFFFF). The error string a user or agent reads
// must therefore carry no unencodable unit of its own: it can be printed,
// logged, piped or written back without turning into U+FFFD or mojibake. The
// unpaired-surrogate display contract in schema-error-display.test.ts makes
// the same promise for surrogates; this file pins it for U+FFFF itself.
function expectDisplaySafe(message: string): void {
  expect(findUnencodableChar(message)).toBeUndefined();
  expect(message).not.toContain(FFFF);
  expect(message).not.toContain(FFFE);
}

function thrownMessage(raw: unknown): string {
  try {
    parseLexicon(raw);
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
  }
  throw new Error('Expected invalid input to be rejected');
}

describe('U+FFFF in a term: rejection and a valid error string', () => {
  it('TermSchema rejects a canonical holding U+FFFF and reports the code point as text', () => {
    const result = TermSchema.safeParse({ canonical: `Ash${FFFF}lr` });

    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected U+FFFF to be rejected');
    expect(result.error.issues).toEqual([
      { code: 'custom', path: ['canonical'], message: `${reason} in term "Ash\\uFFFFlr"` },
    ]);
    expectDisplaySafe(result.error.issues[0]?.message ?? '');
  });

  it('LexiconSchema rejects the offending term at its index and every issue message is display-safe', () => {
    const result = LexiconSchema.safeParse({
      terms: [
        { canonical: 'Valid' },
        { canonical: 'Clean', aliases: ['ok', `b${FFFF}d`], notes: `n${FFFF}` },
      ],
    });

    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected U+FFFF to be rejected');
    expect(result.error.issues.map((issue) => issue.path)).toEqual([
      ['terms', 1, 'aliases', 1],
      ['terms', 1, 'notes'],
    ]);
    for (const issue of result.error.issues) {
      expect(issue.message).toBe(`${reason} in term "Clean"`);
      expectDisplaySafe(issue.message);
    }
  });

  it('parseLexicon throws an error naming U+FFFF that itself holds no unencodable unit', () => {
    const message = thrownMessage({ terms: [{ canonical: `Ash${FFFF}lr` }] });

    expect(message).toBe(
      `Invalid lexicon:\n  - terms[0].canonical: ${reason} in term "Ash\\uFFFFlr"`,
    );
    // The offending code point is reported as the text "U+FFFF" and the term
    // name is escaped, so the whole diagnostic is safe to emit.
    expect(message).toContain('U+FFFF');
    expectDisplaySafe(message);
  });

  it('names the right code point: U+FFFF is reported as U+FFFF, not its U+FFFE neighbour', () => {
    for (const [unit, label] of [
      [FFFF, 'U+FFFF'],
      [FFFE, 'U+FFFE'],
    ] as const) {
      const result = TermSchema.safeParse({ canonical: `A${unit}B` });
      expect(result.success).toBe(false);
      if (result.success) throw new Error('Expected the term to be rejected');
      expect(result.error.issues[0]?.message).toBe(
        `must not contain ${label} (${UNENCODABLE_NOTE}) in term "A\\u${label.slice(2)}B"`,
      );
      expectDisplaySafe(result.error.issues[0]?.message ?? '');
    }
  });
});
