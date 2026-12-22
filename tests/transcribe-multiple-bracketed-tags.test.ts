import { describe, expect, it } from 'vitest';
import { fakeTranscript as transcribe } from './helpers/fake-whisper.js';

// A real whisper transcript can carry several bracketed tags spread across
// the utterance, not only next to each other (see
// tests/transcribe-adjacent-bracketed-tags.test.ts). Through the whole stage
// (whisper JSON or stdout -> cleanTranscript -> normalize) each tag is removed
// and the spoken words stay in order.
describe('transcribeFile multiple bracketed tags', () => {
  it.each([
    ['one JSON segment', { segments: ['[MUSIC] send [noise] the report [static]'] }],
    ['a tag between every word', { segments: [' send [MUSIC] the [noise] report [static] '] }],
    ['tags touching the words', { segments: ['send[MUSIC]the[noise]report[static]'] }],
    ['one JSON segment per word and tag', { segments: ['[MUSIC]', ' send', ' [noise]', ' the', ' report', ' [static]'] }],
    ['the stdout fallback', { stdout: '[MUSIC] send [noise] the report [static]' }],
  ])('removes every tag and keeps the words in order from %s', async (_label, whisper) => {
    const result = await transcribe(whisper);
    expect(result.raw).toBe('send the report');
    expect(result.output).toBe('send the report');
    expect(result.raw).not.toMatch(/[[\]]/);
  });

  it('keeps five spoken words in order across four tags', async () => {
    const result = await transcribe({ segments: ['one [a] two [b] three [c] four [d] five'] });
    expect(result.raw).toBe('one two three four five');
  });

  it('still applies the lexicon to words between the tags', async () => {
    const result = await transcribe({ segments: ['[MUSIC] ping [inaudible] ashler [noise] now [static]'] });
    expect(result.raw).toBe('ping ashler now');
    expect(result.output).toBe('ping Ashlr.AI now');
  });
});
