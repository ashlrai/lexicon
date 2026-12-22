/**
 * transcribeFile against a fake whisper-cli, for the tests/transcribe-*.test.ts
 * suites. Eight of them carried this harness nearly word for word; keep the one
 * copy here.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { onTestFinished } from 'vitest';
import type { Lexicon } from '../../src/core/index.js';
import type { ExecResult, VoiceExec } from '../../src/voice/process.js';
import { transcribeFile, type TranscribeOptions, type TranscribeResult } from '../../src/voice/transcribe.js';

/** The one-term lexicon every transcribeFile suite normalizes against. */
export const ASHLR_LEXICON: Lexicon = {
  version: 1,
  terms: [{ canonical: 'Ashlr.AI', aliases: ['Ashler'] }],
};

export interface FakeWhisper {
  /**
   * transcription[].text values whisper writes to `<outBase>.json`. undefined
   * (with no `json`) writes no JSON at all, the way a whisper-cli that printed
   * to stdout does.
   */
  segments?: string[];
  /** Raw bytes to leave at `<outBase>.json` instead of `segments`: malformed or wrong-shape JSON. */
  json?: string;
  stdout?: string;
  stderr?: string;
  /** Exit code, default 0; null models a whisper-cli killed by a signal. */
  code?: number | null;
}

export interface FakeWhisperCapture {
  /** One second of 16 kHz mono s16 silence; only the size is read (wavSeconds). */
  wav: string;
  /** Options that run `whisper` in place of whisper-cli, against ASHLR_LEXICON. */
  options: TranscribeOptions;
  /** The `tmpDir` in `options`: where transcribeFile makes its private scratch directory. */
  tmpDir: string;
  /** Every whisper-cli invocation so far. */
  execCalls: Array<{ cmd: string; args: string[] }>;
}

/**
 * A capture and the transcribeFile options that transcribe it with `whisper`
 * standing in for whisper-cli. Call it inside a test: the scratch directory is
 * removed when that test finishes. Use this over `fakeTranscribe` when the
 * call itself is under test (a throw, say).
 */
export async function fakeWhisperCapture(whisper: FakeWhisper): Promise<FakeWhisperCapture> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-transcribe-'));
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const wav = path.join(dir, 'capture.wav');
  await fs.writeFile(wav, Buffer.alloc(44 + 32_000));
  const tmpDir = path.join(dir, 'tmp');
  const json = whisper.json ?? (whisper.segments && JSON.stringify({ transcription: whisper.segments.map((text) => ({ text })) }));

  const execCalls: FakeWhisperCapture['execCalls'] = [];
  const exec: VoiceExec = async (cmd, args): Promise<ExecResult> => {
    execCalls.push({ cmd, args: [...args] });
    if (json !== undefined) await fs.writeFile(`${args[args.indexOf('-of') + 1]}.json`, json);
    return { code: whisper.code === undefined ? 0 : whisper.code, stdout: whisper.stdout ?? '', stderr: whisper.stderr ?? '' };
  };
  const options: TranscribeOptions = {
    lexicon: ASHLR_LEXICON,
    whisperCli: '/fake/whisper-cli',
    modelOptions: { globalPath: path.join(dir, 'lexicon.yaml'), exists: () => true, fallbackDirs: [] },
    exec,
    tmpDir,
  };
  return { wav, options, tmpDir, execCalls };
}

/** transcribeFile's result for a capture whisper answered with `whisper`, plus the capture it ran on. */
export async function fakeTranscribe(whisper: FakeWhisper): Promise<FakeWhisperCapture & { result: TranscribeResult }> {
  const capture = await fakeWhisperCapture(whisper);
  return { ...capture, result: await transcribeFile(capture.wav, capture.options) };
}

/** Only the result of `fakeTranscribe`, for the suites that assert on nothing else. */
export async function fakeTranscript(whisper: FakeWhisper): Promise<TranscribeResult> {
  return (await fakeTranscribe(whisper)).result;
}
