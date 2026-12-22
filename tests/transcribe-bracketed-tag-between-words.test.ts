import { describe, expect, it } from 'vitest';
import { fakeTranscript as transcribe } from './helpers/fake-whisper.js';

// Regression: a bracketed tag between two words (`send [MUSIC] report`) is
// removed by transcribeFile and both words survive, with the lexicon still
// applied to them. cleanTranscript alone is covered in
// tests/clean-transcript-bracketed-tag.test.ts; this goes through the whole
// stage: whisper JSON or stdout -> cleanTranscript -> normalize.
describe('transcribeFile bracketed tag between words', () => {
  it.each([
    ['one JSON segment', { segments: [' send [MUSIC] report '] }],
    ['the tag as its own JSON segment', { segments: [' send', ' [MUSIC]', ' report'] }],
    ['a tag touching both words', { segments: ['send[MUSIC]report'] }],
    ['the stdout fallback', { stdout: 'send [MUSIC] report' }],
  ])('removes the tag and keeps both words from %s', async (_label, whisper) => {
    const result = await transcribe(whisper);
    expect(result.raw).toBe('send report');
    expect(result.output).toBe('send report');
    expect(result.raw).not.toContain('[');
  });

  it('still applies the lexicon to the words around the tag', async () => {
    const result = await transcribe({ segments: [' ping [inaudible] ashler '] });
    expect(result.raw).toBe('ping ashler');
    expect(result.output).toBe('ping Ashlr.AI');
  });
});

describe('transcribeFile empty bracketed tag', () => {
  // docs/CONTRACT.md: bracketed tags are always dropped, so `[]` goes too.
  it.each([
    ['one JSON segment', { segments: [' send [] report '] }],
    ['the tag as its own JSON segment', { segments: [' send', ' []', ' report'] }],
    ['a tag touching both words', { segments: ['send[]report'] }],
    ['the stdout fallback', { stdout: 'send [] report' }],
  ])('removes the empty tag and keeps both words from %s', async (_label, whisper) => {
    const result = await transcribe(whisper);
    expect(result.raw).toBe('send report');
    expect(result.output).toBe('send report');
    expect(result.raw).not.toContain('[');
  });

  it('still applies the lexicon to the words around an empty tag', async () => {
    const result = await transcribe({ segments: [' ping [] ashler '] });
    expect(result.raw).toBe('ping ashler');
    expect(result.output).toBe('ping Ashlr.AI');
  });
});

describe('transcribeFile bracketed tag inside a phrase', () => {
  it('preserves spoken words in order when they also appear inside the tag', async () => {
    const result = await transcribe({ segments: ['Turn the lights off [lights off] then turn the lights on.'] });
    expect(result.raw).toBe('Turn the lights off then turn the lights on.');
    expect(result.output).toBe(result.raw);
  });

  it('joins the words around a tag that spans lines', async () => {
    const result = await transcribe({ segments: [' send [MUSIC\nPLAYING] report '] });
    expect(result.raw).toBe('send report');
    expect(result.output).toBe('send report');
  });

  it('keeps both halves of a word pair the tag split', async () => {
    const result = await transcribe({ segments: [' ash [inaudible] ler is here '] });
    expect(result.raw).toBe('ash ler is here');
  });
});
