/**
 * The helpers bench/audio/run.ts and bench/audio/compare.ts share. compare.ts
 * re-scores transcripts run.ts cached, so the cache key and the sentence key
 * are pinned here: a change to either orphans every cached transcript.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { countOccurrences, isHard } from '../lib.js';
import { cacheKey, fold, loadSentences, loose, rawTokens, stripEdges, tokens } from './shared.js';

function corpus(...lines: unknown[]): string {
  const file = join(mkdtempSync(join(tmpdir(), 'lexicon-audio-')), 'sentences.jsonl');
  writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  return file;
}

describe('bench/audio shared helpers', () => {
  it('loads the committed corpus, with spoken defaulting to expected', () => {
    const sentences = loadSentences();
    expect(sentences.length).toBeGreaterThan(0);
    expect(new Set(sentences.map((s) => s.id)).size).toBe(sentences.length);
    for (const s of sentences) {
      expect(s.spoken.length).toBeGreaterThan(0);
      for (const t of s.terms) expect(s.expected).toContain(t);
    }
  });

  it('reads one sentence per non-blank line', () => {
    const file = corpus(
      { id: 'a', category: 'brand', expected: 'ask Ashlr.AI', terms: ['Ashlr.AI'] },
      '',
      { id: 'b', category: 'prose', expected: 'plain words', spoken: 'plane words', terms: [], note: 'expected-hard: homophone' },
    );
    expect(loadSentences(file)).toEqual([
      { id: 'a', category: 'brand', expected: 'ask Ashlr.AI', spoken: 'ask Ashlr.AI', terms: ['Ashlr.AI'] },
      { id: 'b', category: 'prose', expected: 'plain words', spoken: 'plane words', terms: [], note: 'expected-hard: homophone' },
    ]);
    expect(loadSentences(file).map(isHard)).toEqual([false, true]);
  });

  it('names the line of a malformed sentence', () => {
    const ok = { id: 'a', category: 'brand', expected: 'ask Ashlr.AI', terms: ['Ashlr.AI'] };
    expect(() => loadSentences(corpus(ok, '{'))).toThrow(/sentences line 2: invalid JSON/);
    expect(() => loadSentences(corpus(ok, ok))).toThrow('sentences line 2: duplicate id "a"');
    expect(() => loadSentences(corpus({ ...ok, category: 'nope' }))).toThrow('sentences line 1 (a): unknown category "nope"');
    expect(() => loadSentences(corpus({ ...ok, terms: ['Vercel'] }))).toThrow('expected text does not contain term "Vercel"');
    expect(() => loadSentences(corpus({ ...ok, terms: 'Ashlr.AI' }))).toThrow('"terms" must be a string array');
  });

  it('keys a transcript by model, prompt, voice, sentence id and spoken text', () => {
    const s = { id: 'brand-01', spoken: 'ask Ashlr.AI' };
    expect(cacheKey('base.en', undefined, 'Samantha', s)).toBe('base.en|nop|Samantha|brand-01|80f55523');
    expect(cacheKey('base.en', 'Ashlr.AI', 'Samantha', s)).toBe('base.en|p:c744924b|Samantha|brand-01|80f55523');
    // An empty prompt is still a prompted run, not an unprompted one.
    expect(cacheKey('base.en', '', 'Samantha', s)).toBe('base.en|p:da39a3ee|Samantha|brand-01|80f55523');
  });

  it('folds diacritics and strips only edge punctuation', () => {
    expect(fold('Bjørn Wróblewski Straße')).toBe('Bjorn Wroblewski Strasse');
    expect(stripEdges('"Ashlr.AI,"')).toBe('Ashlr.AI');
    expect(rawTokens('Use Next.js, -- ‘now’!')).toEqual(['Use', 'Next.js,', "'now'!"]);
    expect(tokens('Use Next.js, -- ‘now’!')).toEqual(['Use', 'Next.js', 'now']);
    expect(loose('  Ask ASHLR.AI, please. ')).toBe('ask ashlr.ai please');
    expect(loose('Ashlr AI')).not.toBe(loose('Ashlr.AI'));
  });

  it('counts non-overlapping occurrences', () => {
    expect(countOccurrences('aaaa', 'aa')).toBe(2);
    expect(countOccurrences('Vercel and Vercel', 'Vercel')).toBe(2);
    expect(countOccurrences('anything', '')).toBe(0);
  });
});
