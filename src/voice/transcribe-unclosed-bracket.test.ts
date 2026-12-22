import { describe, expect, it } from 'vitest';
import { cleanTranscript } from './transcribe.js';

describe('cleanTranscript unclosed bracket', () => {
  it('keeps ordinary text and a trailing unclosed bracket', () => {
    expect(cleanTranscript('hello world [unfinished')).toBe('hello world [unfinished');
  });

  it('keeps a leading unclosed bracket and the words after it', () => {
    expect(cleanTranscript('[start of a sentence')).toBe('[start of a sentence');
  });

  it('keeps a bare unclosed bracket between words', () => {
    expect(cleanTranscript('before [ after')).toBe('before [ after');
  });

  it('still strips a closed tag but leaves the unclosed bracket intact', () => {
    expect(cleanTranscript('one [MUSIC] two [three four')).toBe('one two [three four');
  });

  it('leaves text with only an unclosed bracket unchanged across runs', () => {
    const once = cleanTranscript('fix the bug in [array');
    expect(once).toBe('fix the bug in [array');
    expect(cleanTranscript(once)).toBe(once);
  });
});
