import { describe, expect, it } from 'vitest';
import { fakeTranscript as transcribe } from './helpers/fake-whisper.js';

// Regression: bracketed tags with no whitespace between them
// (`send [MUSIC][inaudible] report`, `send[MUSIC][noise]report`) are each
// removed by transcribeFile and the spoken words around them survive, with
// the lexicon still applied. cleanTranscript alone is covered in
// tests/clean-transcript-consecutive-bracketed-tags.test.ts; this goes
// through the whole stage: whisper JSON or stdout -> cleanTranscript ->
// normalize. The no-whitespace adjacency must sit inside one JSON segment
// or in the stdout fallback: parseWhisperOutput joins segments with a
// space, so one tag per segment lands as the spaced case.
describe('transcribeFile adjacent bracketed tags', () => {
  it.each([
    ['one JSON segment', { segments: [' send [MUSIC][noise] report '] }],
    ['tags touching both words', { segments: ['send[MUSIC][inaudible]report'] }],
    ['tags touching the first word', { segments: ['send[MUSIC][noise] report'] }],
    ['tags touching the second word', { segments: ['send [MUSIC][noise]report'] }],
    ['three tags in a row', { segments: ['send [MUSIC][inaudible][static] report'] }],
    ['an empty tag before a noise tag', { segments: ['send [][MUSIC] report'] }],
    ['adjacent tags at the start', { segments: ['[MUSIC][noise] send report'] }],
    ['adjacent tags at the end', { segments: ['send report [MUSIC][noise]'] }],
    ['one tag per JSON segment', { segments: ['send', '[MUSIC]', '[noise]', 'report'] }],
    ['the stdout fallback', { stdout: 'send [MUSIC][noise] report' }],
    ['stdout fallback, tags touching both words', { stdout: 'send[MUSIC][noise]report' }],
  ])('removes every tag and keeps both words from %s', async (_label, whisper) => {
    const result = await transcribe(whisper);
    expect(result.raw).toBe('send report');
    expect(result.output).toBe('send report');
    expect(result.raw).not.toContain('[');
    expect(result.raw).not.toContain(']');
  });

  it('asserts the exact cleaned transcript and never joins the surrounding words', async () => {
    const result = await transcribe({ segments: ['send[MUSIC][inaudible]report'] });
    expect(result.raw).toBe('send report');
    expect(result.raw).not.toContain('sendreport');
    for (const body of ['MUSIC', 'inaudible']) {
      expect(result.raw).not.toContain(body);
    }
  });

  it('keeps the spoken text around the tags in a noisier transcript', async () => {
    const result = await transcribe({ segments: [' send [MUSIC][noise] report (applause) *laughs* [static][beep] today '] });
    expect(result.raw).toBe('send report today');
    expect(result.output).toBe('send report today');
  });

  it('still applies the lexicon to the words around the adjacent tags', async () => {
    const result = await transcribe({ segments: [' ping [MUSIC][noise] ashler '] });
    expect(result.raw).toBe('ping ashler');
    expect(result.output).toBe('ping Ashlr.AI');
    expect(result.normalized.changed).toBe(true);
    expect(result.normalized.replacements).toHaveLength(1);
  });

  it('cleans a transcript of only adjacent tags to an empty string', async () => {
    const result = await transcribe({ segments: [' [MUSIC][noise][static] '] });
    expect(result.raw).toBe('');
    expect(result.output).toBe('');
  });
});
