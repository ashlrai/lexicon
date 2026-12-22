import { promises as fs } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { transcribeFile, WhisperExitError } from '../src/voice/transcribe.js';
import { fakeTranscript, fakeWhisperCapture, type FakeWhisper } from './helpers/fake-whisper.js';

// Contract: docs/CONTRACT.md, src/voice/transcribe.ts. transcribeFile throws
// WhisperExitError on a non-zero exit only when whisper-cli wrote no JSON;
// whatever transcript it did recover - a JSON written before a crash, or the
// stdout parseWhisperOutput falls back to when the JSON is missing, malformed
// or the wrong shape - goes through cleanTranscript and normalize like a
// clean run. A bracketed tag leading that recovered transcript is removed and
// every following word survives, so the first spoken word still leads `raw`.
// The clean-run cases live in tests/transcribe-bracketed-tag-start.test.ts;
// this file covers the recovery paths, where the contract's throw is keyed to
// `json === undefined` alone.
const transcribe = (whisper: FakeWhisper) => fakeTranscript({ stderr: 'whisper: boom', ...whisper });

describe('transcribeFile bracketed tag at the start on recovered output', () => {
  it.each([
    ['a non-zero exit that still wrote JSON', {
      code: 1,
      json: JSON.stringify({ transcription: [{ text: ' [MUSIC] send the report ' }] }),
    }],
    ['a killed whisper-cli that still wrote JSON', {
      code: null,
      json: JSON.stringify({ transcription: [{ text: '[BLANK_AUDIO] send the report' }] }),
    }],
    ['malformed JSON falling back to stdout', {
      json: '{"transcription": [{"text": "send',
      stdout: '[MUSIC] send the report',
    }],
    ['JSON without a transcription field falling back to stdout', {
      json: '{}',
      stdout: '[MUSIC] send the report',
    }],
    ['a non-array transcription falling back to stdout', {
      json: JSON.stringify({ transcription: 'send the report' }),
      stdout: '[MUSIC] send the report',
    }],
    ['a null segment falling back to stdout', {
      json: '{"transcription": [null, {"text": "send the report"}]}',
      stdout: '[MUSIC] send the report',
    }],
  ])('removes the leading tag and keeps every following word when %s', async (_label, whisper) => {
    const result = await transcribe(whisper);
    expect(result.raw).toBe('send the report');
    expect(result.output).toBe('send the report');
    expect(result.raw.startsWith('send')).toBe(true);
    expect(result.raw).not.toContain('[');
    expect(result.raw).not.toContain(']');
    // normalize() received the cleaned transcript, not whisper's tagged text.
    expect(result.normalized.input).toBe('send the report');
  });

  it('still applies the lexicon to the first word after a recovered leading tag', async () => {
    const result = await transcribe({
      code: 1,
      json: JSON.stringify({ transcription: [{ text: ' [inaudible] ashler called ' }] }),
    });
    expect(result.raw).toBe('ashler called');
    expect(result.output).toBe('Ashlr.AI called');
    expect(result.normalized.changed).toBe(true);
  });

  it('lets a written but empty transcription stand over a tagged stdout', async () => {
    const result = await transcribe({ code: 1, json: '{"transcription": []}', stdout: '[MUSIC] send the report' });
    expect(result.raw).toBe('');
    expect(result.output).toBe('');
  });

  it('throws WhisperExitError and still removes the private scratch directory when no JSON was written', async () => {
    const { wav, options, tmpDir } = await fakeWhisperCapture({ code: 1, stdout: '[MUSIC] send the report', stderr: 'whisper: segfault' });

    let err: unknown;
    try {
      await transcribeFile(wav, options);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(WhisperExitError);
    expect((err as WhisperExitError).message).toBe('whisper-cli exited 1: whisper: segfault');
    expect((err as WhisperExitError).whisperCli).toBe('/fake/whisper-cli');
    // The tagged stdout is never returned as `raw`, and the 0700 scratch
    // directory went away on the throwing path too.
    expect(await fs.readdir(tmpDir)).toEqual([]);
  });
});
