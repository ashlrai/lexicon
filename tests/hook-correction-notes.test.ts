import { describe, expect, it } from 'vitest';
import {
  CORRECTION_LIST_MAX_CHARS,
  CORRECTION_NOTES_MAX,
  capCorrectionList,
  formatCorrectionNote,
  formatCorrectionNotes,
  formatStaleProblemNote,
} from '../src/hooks/user-prompt-submit.js';

const pair = (n: number) => ({ heard: `heard${n}`, meant: `Meant${n}` });

describe('capCorrectionList', () => {
  it('returns a list that fits untouched', () => {
    expect(capCorrectionList('a -> b\nc -> d')).toBe('a -> b\nc -> d');
  });

  it('merges identical lines with a count when that is enough to fit', () => {
    const line = 'Ashler -> Ashlr.AI';
    const out = capCorrectionList(Array(500).fill(line).join('\n'), 300);
    expect(out).toBe(`${line} (500 times)`);
  });

  it('keeps distinct lines from the start and says how many were left out', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `spelling${i} -> Canonical${i}`);
    const out = capCorrectionList(lines.join('\n'), 300);
    expect(out.length).toBeLessThanOrEqual(300);
    const kept = out.split('\n');
    expect(kept[0]).toBe(lines[0]);
    const closing = kept[kept.length - 1] ?? '';
    const left = Number(/^\.\.\. (\d+) more corrections not listed/.exec(closing)?.[1]);
    expect(left).toBeGreaterThan(0);
    expect(kept.length - 1 + left).toBe(100);
    expect(closing).toContain('normalize_transcript');
  });

  it('is bounded by the default cap', () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `x${i} -> Y${i}`).join('\n');
    expect(capCorrectionList(lines).length).toBeLessThanOrEqual(CORRECTION_LIST_MAX_CHARS);
  });
});

describe('formatCorrectionNote(s)', () => {
  it('names both spellings and the learn_correction tool', () => {
    const note = formatCorrectionNote({ heard: 'Ashler', meant: 'Ashlr.AI' });
    expect(note).toContain('"Ashler" should be "Ashlr.AI"');
    expect(note).toContain('learn_correction');
  });

  it('quotes a spelling holding a quote so it cannot end the argument early', () => {
    const note = formatCorrectionNote({ heard: 'say "hi', meant: 'Hi' });
    expect(note).toContain('"say \\"hi"');
  });

  it('lists up to the cap then one line for the rest, singular and plural', () => {
    const all = Array.from({ length: CORRECTION_NOTES_MAX + 2 }, (_, i) => pair(i));
    const lines = formatCorrectionNotes(all).split('\n');
    expect(lines).toHaveLength(CORRECTION_NOTES_MAX + 1);
    expect(lines[CORRECTION_NOTES_MAX]).toMatch(/^\.\.\. 2 more spelling corrections /);
    const one = formatCorrectionNotes(all.slice(0, CORRECTION_NOTES_MAX + 1)).split('\n');
    expect(one[CORRECTION_NOTES_MAX]).toMatch(/^\.\.\. 1 more spelling correction in/);
  });

  it('adds no trailer when everything fits, and nothing for none', () => {
    expect(formatCorrectionNotes([pair(1)]).split('\n')).toHaveLength(1);
    expect(formatCorrectionNotes([])).toBe('');
  });
});

describe('formatStaleProblemNote', () => {
  it('reports the problem and how to fix it without claiming certainty', () => {
    const note = formatStaleProblemNote('line 4: bad indent');
    expect(note).toContain('looks broken');
    expect(note).toContain('line 4: bad indent');
    expect(note).toContain('lexicon edit');
  });
});
