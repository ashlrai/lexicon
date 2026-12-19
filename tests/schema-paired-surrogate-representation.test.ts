import { describe, expect, it } from 'vitest';
import { LexiconSchema, parseLexicon } from '../src/core/schema.js';

describe('a valid supplementary character written as a surrogate pair', () => {
  const pairedRocket = '\uD83D\uDE80';
  const rocket = '🚀';

  it('accepts the paired-surrogate representation and preserves the character', () => {
    const input = {
      terms: [
        {
          canonical: `Launch${pairedRocket}`,
          aliases: [`go ${pairedRocket}`],
          notes: `ready ${pairedRocket}`,
        },
      ],
      settings: { protectedWords: [pairedRocket] },
    };

    const result = LexiconSchema.safeParse(input);
    expect(result.success).toBe(true);
    if (!result.success) throw new Error('Expected a valid surrogate pair to be accepted');

    expect(result.data.terms[0].canonical).toBe(`Launch${rocket}`);
    expect(result.data.terms[0].aliases).toEqual([`go ${rocket}`]);
    expect(result.data.terms[0].notes).toBe(`ready ${rocket}`);
    expect(result.data.settings?.protectedWords).toEqual([rocket]);

    expect([...result.data.terms[0].canonical]).toEqual(['L', 'a', 'u', 'n', 'c', 'h', rocket]);
    expect(result.data.terms[0].canonical.endsWith(rocket)).toBe(true);
  });

  it('preserves the same character through parseLexicon', () => {
    const lexicon = parseLexicon({
      terms: [{ canonical: pairedRocket, aliases: [pairedRocket], notes: pairedRocket }],
      settings: { protectedWords: [pairedRocket] },
    });

    expect(lexicon.terms[0].canonical).toBe(rocket);
    expect(lexicon.terms[0].aliases).toEqual([rocket]);
    expect(lexicon.terms[0].notes).toBe(rocket);
    expect(lexicon.settings?.protectedWords).toEqual([rocket]);
    expect([...lexicon.terms[0].canonical]).toEqual([rocket]);
  });
});
