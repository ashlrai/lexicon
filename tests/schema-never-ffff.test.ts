import { describe, expect, it } from 'vitest';
import { LexiconSchema, UNENCODABLE_NOTE, parseLexicon } from '../src/core/schema.js';

describe('U+FFFF in a never entry', () => {
  it('rejects the entry and identifies its path and offending code point', () => {
    const input = { terms: [{ canonical: 'Rocket', never: ['safe', 'bad\uFFFFword'] }] };
    const message = `must not contain U+FFFF (${UNENCODABLE_NOTE}) in term "Rocket"`;
    const result = LexiconSchema.safeParse(input);

    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected U+FFFF to be rejected');
    expect(result.error.issues.map(({ path, message }) => ({ path, message }))).toEqual([
      { path: ['terms', 0, 'never', 1], message },
    ]);
    expect(() => parseLexicon(input)).toThrow(`terms[0].never[1]: ${message}`);
  });
});
