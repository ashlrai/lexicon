import { describe, expect, it } from 'vitest';
import { cleanTranscript } from './transcribe.js';

describe('cleanTranscript one-word asterisk stage direction', () => {
  it('removes the direction and keeps surrounding words in order', () => {
    expect(cleanTranscript('please *sighs* open the file')).toBe('please open the file');
  });

  it('removes a direction at the start or end', () => {
    expect(cleanTranscript('*laughs* run the tests')).toBe('run the tests');
    expect(cleanTranscript('run the tests *coughs*')).toBe('run the tests');
  });

  it('handles several directions between ordinary words', () => {
    expect(cleanTranscript('one *pauses* two *sighs* three')).toBe('one two three');
  });
});
