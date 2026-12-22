import { describe, expect, it } from 'vitest';
import { cleanTranscript } from '../src/voice/transcribe.js';

describe('cleanTranscript empty input', () => {
  it('returns an empty string for an empty transcript without throwing', () => {
    expect(() => cleanTranscript('')).not.toThrow();
    expect(cleanTranscript('')).toBe('');
  });

  it.each(['   ', '\n', '\t \n  '])('returns an empty string for whitespace-only %j', (input) => {
    expect(cleanTranscript(input)).toBe('');
  });

  it.each(['[MUSIC]', '[BLANK_AUDIO]', '(applause)', '*laughs*', '[MUSIC] (applause)'])(
    'returns an empty string when only noise annotations remain: %s',
    (input) => {
      expect(cleanTranscript(input)).toBe('');
    },
  );
});
