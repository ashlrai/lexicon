import { describe, expect, it } from 'vitest';
import { charMask, maskDistanceBound, osaDistance } from '../src/core/matcher/text.js';

/** Small deterministic PRNG so a failure reproduces. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe('charMask / maskDistanceBound', () => {
  it('is zero for equal strings and for anagrams', () => {
    expect(maskDistanceBound(charMask('lexicon'), charMask('lexicon'))).toBe(0);
    expect(maskDistanceBound(charMask('listen'), charMask('silent'))).toBe(0);
  });

  it('never exceeds the OSA distance, so the fuzzy prefilter cannot drop a match', () => {
    const next = rng(7);
    const alphabet = 'abcdefghijklmnopqrstuvwxyz .-0123456789ÉÑ';
    const word = (): string => {
      const n = 1 + Math.floor(next() * 14);
      let w = '';
      for (let i = 0; i < n; i++) w += alphabet[Math.floor(next() * alphabet.length)];
      return w;
    };
    for (let i = 0; i < 5000; i++) {
      const a = word();
      // Half the pairs are near neighbours (a few edits apart), where the bound matters.
      const b = i % 2 === 0 ? word() : a.slice(1) + alphabet[Math.floor(next() * alphabet.length)];
      expect(maskDistanceBound(charMask(a), charMask(b))).toBeLessThanOrEqual(osaDistance(a, b));
    }
  });
});
