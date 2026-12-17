/**
 * The matcher's tuning knobs (src/core/matcher/tuning.ts), pinned by what they
 * do to a transcript: the lone-token spelling bar, numerals and abbreviations
 * never swallowed by a phonetic window, function words never at the edge of an
 * inexact window, and domain suffixes yielding a short implicit alias.
 */
import { describe, expect, it } from 'vitest';
import { buildIndex, findReplacements } from '../src/core/matcher.js';
import {
  DOMAIN_SUFFIX,
  FUNCTION_WORDS,
  PHONETIC_LONE_KEY3_MIN_SIM,
  PHONETIC_LONE_KEY4_MIN_SIM,
  loneTokenMinSim,
  isNonWordToken,
} from '../src/core/matcher/tuning.js';
import type { Replacement, Term } from '../src/core/types.js';

function find(text: string, terms: Term[]): Replacement[] {
  return findReplacements(text, buildIndex({ version: 1, terms }));
}

function rewrite(text: string, terms: Term[]): string {
  let out = text;
  const reps = find(text, terms);
  for (let i = reps.length - 1; i >= 0; i--) out = out.slice(0, reps[i].start) + reps[i].replacement + out.slice(reps[i].end);
  return out;
}

describe('loneTokenMinSim', () => {
  it('asks short phonetic keys for the most spelling evidence and long keys for none', () => {
    expect(loneTokenMinSim(1)).toBe(PHONETIC_LONE_KEY3_MIN_SIM);
    expect(loneTokenMinSim(3)).toBe(PHONETIC_LONE_KEY3_MIN_SIM);
    expect(loneTokenMinSim(4)).toBe(PHONETIC_LONE_KEY4_MIN_SIM);
    expect(loneTokenMinSim(5)).toBe(0);
    expect(loneTokenMinSim(12)).toBe(0);
    expect(PHONETIC_LONE_KEY3_MIN_SIM).toBeGreaterThan(PHONETIC_LONE_KEY4_MIN_SIM);
  });
});

describe('isNonWordToken', () => {
  it('is true for numerals and spelled-out abbreviations', () => {
    for (const t of ['2', '42', '3.5', '1,000', 'i.e', 'e.g', 'a.m', 'p.m']) expect(isNonWordToken(t), t).toBe(true);
  });

  it('is false for words, even short ones, and for alphanumerics', () => {
    for (const t of ['a', 'ai', 'io', 'kubernetes', 'auth0', 'b2b', 'mp3', 'node.js']) expect(isNonWordToken(t), t).toBe(false);
  });
});

describe('DOMAIN_SUFFIX', () => {
  it('splits a canonical into its short name and a known domain suffix', () => {
    expect('Ashlr.AI'.match(DOMAIN_SUFFIX)?.[1]).toBe('Ashlr');
    expect('Otter.ai'.match(DOMAIN_SUFFIX)?.[1]).toBe('Otter');
    expect('Entire.io'.match(DOMAIN_SUFFIX)?.[1]).toBe('Entire');
    expect('Next.js'.match(DOMAIN_SUFFIX)).toBeNull();
    expect('Node.js'.match(DOMAIN_SUFFIX)).toBeNull();
    expect('a.ai'.match(DOMAIN_SUFFIX)).toBeNull();
  });

  it('gives a domain-style term its short spoken name as an alias', () => {
    expect(rewrite('ask ashlr about it', [{ canonical: 'Ashlr.AI', aliases: [] }])).toBe('ask Ashlr.AI about it');
  });
});

describe('FUNCTION_WORDS', () => {
  it('holds articles, prepositions, pronouns and auxiliaries, but not the word-final "her" of "dock her"', () => {
    for (const w of ['a', 'the', 'to', 'of', 'is', 'it', 'not', 'would', 'which']) expect(FUNCTION_WORDS.has(w), w).toBe(true);
    expect(FUNCTION_WORDS.has('her')).toBe(false);
    expect(FUNCTION_WORDS.has('docker')).toBe(false);
  });

  it('is lower case with no blanks', () => {
    for (const w of FUNCTION_WORDS) expect(w).toMatch(/^[a-z]+$/);
  });

  it('keeps a neighbouring function word out of a rewrite', () => {
    // "to" belongs to the sentence, not to the garbled name beside it.
    expect(rewrite('said to cooper netties again', [{ canonical: 'Kubernetes', aliases: [] }])).toBe('said to Kubernetes again');
  });
});

describe('lone-token spelling bar', () => {
  const locus: Term = { canonical: 'Locus', aliases: [] };

  it('rewrites a close misspelling of a short-key term', () => {
    expect(rewrite('open lokus now', [locus])).toBe('open Locus now');
  });

  it('leaves an everyday word that merely sounds like it alone', () => {
    for (const word of ['lacks', 'locks', 'likes', 'leaks']) {
      expect(rewrite(`it ${word} a thing`, [locus]), word).toBe(`it ${word} a thing`);
    }
  });

  it('does not turn a capitalised common word into a term on sound alone', () => {
    expect(rewrite('Inter is a font', [{ canonical: 'Entire.io', aliases: [] }])).toBe('Inter is a font');
  });
});

describe('numerals and abbreviations stay out of a phonetic window', () => {
  const k8s: Term = { canonical: 'Kubernetes', aliases: [] };

  it('does not swallow "i.e." into the replacement', () => {
    const out = rewrite('cooper netties i.e. Terraform', [k8s, { canonical: 'Terraform', aliases: [] }]);
    expect(out).toContain('i.e.');
    expect(out).toContain('Terraform');
  });

  it('does not swallow a trailing numeral', () => {
    expect(rewrite('cooper netties 2 clusters', [k8s])).toBe('Kubernetes 2 clusters');
  });

  it('still matches a term whose own name ends in a number', () => {
    expect(rewrite('use clawd 4 today', [{ canonical: 'Claude 4', aliases: [] }])).toBe('use Claude 4 today');
  });
});
