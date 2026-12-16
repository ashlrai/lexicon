/**
 * `lexicon voice`: the command-line contract of runVoiceCli, driven through the
 * real program so the flag spelling and the option mapping are pinned together.
 * voice.js (ffmpeg, whisper.cpp, the microphone) is mocked: what this file
 * asserts is which runner each mode reaches, with which options, and that a
 * refused flag combination fails loudly instead of dropping a flag.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildProgram } from '../src/cli/program.js';
import type { VoiceOptions } from '../src/voice/voice.js';
import { makeIO } from './helpers.js';

const voice = vi.hoisted(() => ({
  runVoice: vi.fn<(o: VoiceOptions, io: unknown) => Promise<number>>(),
  runVoiceStatus: vi.fn<(o: VoiceOptions, io: unknown) => Promise<number>>(),
  runVoiceToggle: vi.fn<(o: VoiceOptions, io: unknown) => Promise<number>>(),
  runVoiceListDevices: vi.fn<(o: VoiceOptions, io: unknown) => Promise<number>>(),
}));

vi.mock('../src/voice/voice.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/voice/voice.js')>()),
  runVoice: voice.runVoice,
  runVoiceStatus: voice.runVoiceStatus,
  runVoiceToggle: voice.runVoiceToggle,
  runVoiceListDevices: voice.runVoiceListDevices,
}));

const DEFAULTS: VoiceOptions = {
  model: 'base.en',
  lang: 'en',
  translate: false,
  prompt: true,
  history: true,
  copy: false,
  paste: false,
  json: false,
  quiet: false,
};

function cli(): { run: (...args: string[]) => Promise<unknown>; io: ReturnType<typeof makeIO> } {
  const io = makeIO();
  const program = buildProgram(io);
  return { run: (...args: string[]) => program.parseAsync(['node', 'lexicon', ...args]), io };
}

beforeEach(() => {
  for (const fn of Object.values(voice)) fn.mockReset().mockResolvedValue(0);
  process.exitCode = undefined;
});

describe('lexicon voice: one mode per call', () => {
  it('refuses --toggle with --status, naming both flags', async () => {
    const { run, io } = cli();
    await run('voice', '--toggle', '--status');
    expect(process.exitCode).toBe(1);
    expect(io.err).toContain('--toggle and --status cannot be combined');
    expect(io.err).toContain('pass one of --toggle, --status or --list-devices');
    expect(voice.runVoiceToggle).not.toHaveBeenCalled();
    expect(voice.runVoiceStatus).not.toHaveBeenCalled();
  });

  it('refuses --status with --list-devices, and the JSON failure carries the exit code', async () => {
    const { run, io } = cli();
    await run('voice', '--status', '--list-devices', '--json');
    expect(process.exitCode).toBe(1);
    const doc = JSON.parse(io.out);
    expect(doc).toEqual({
      ok: false,
      error: '--status and --list-devices cannot be combined',
      nextStep: 'pass one of --toggle, --status or --list-devices (see lexicon voice --help)',
      code: 1,
    });
    expect(voice.runVoiceStatus).not.toHaveBeenCalled();
  });

  it('runs the mode that was asked for when only one is given', async () => {
    const { run } = cli();
    await run('voice', '--status');
    expect(voice.runVoiceStatus).toHaveBeenCalledOnce();
    await run('voice', '--list-devices');
    expect(voice.runVoiceListDevices).toHaveBeenCalledOnce();
    await run('voice', '--toggle');
    expect(voice.runVoiceToggle).toHaveBeenCalledOnce();
    expect(voice.runVoice).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });
});

describe('lexicon voice: flags that only a recording reads', () => {
  it('refuses --status --seconds, naming the flag and why', async () => {
    const { run, io } = cli();
    await run('voice', '--status', '--seconds', '5');
    expect(process.exitCode).toBe(1);
    expect(io.err).toContain('--seconds only applies to a recording; --status records nothing');
    expect(io.err).toContain('drop --seconds, or run lexicon voice without --status to record');
    expect(voice.runVoiceStatus).not.toHaveBeenCalled();
  });

  it('names every ignored flag a --list-devices call was given', async () => {
    const { run, io } = cli();
    await run('voice', '--list-devices', '--model', 'small.en', '--no-prompt', '--paste');
    expect(process.exitCode).toBe(1);
    expect(io.err).toContain('--model, --no-prompt, --paste only apply to a recording; --list-devices records nothing');
  });

  it('accepts the flags --status ignores when they were never passed on the command line', async () => {
    const { run } = cli();
    // --model and --lang have defaults; only flags actually given on the
    // command line count as ignored (getOptionValueSource, not the value).
    await run('voice', '--status');
    expect(voice.runVoiceStatus).toHaveBeenCalledOnce();
    expect(voice.runVoiceStatus.mock.calls[0][0]).toEqual(DEFAULTS);
  });
});

describe('lexicon voice: option mapping', () => {
  it('maps the defaults onto VoiceOptions', async () => {
    const { run } = cli();
    await run('voice');
    expect(voice.runVoice).toHaveBeenCalledWith(DEFAULTS, expect.anything());
  });

  it('forwards the recording flags as given', async () => {
    const { run } = cli();
    await run(
      'voice', '--seconds', '30', '--device', 'USB mic', '--model', 'small.en', '--lang', 'fr',
      '--translate', '--no-prompt', '--no-history', '--copy', '--json', '--quiet',
    );
    expect(voice.runVoice).toHaveBeenCalledWith(
      {
        seconds: 30,
        device: 'USB mic',
        model: 'small.en',
        lang: 'fr',
        translate: true,
        prompt: false,
        history: false,
        copy: true,
        paste: false,
        json: true,
        quiet: true,
      },
      expect.anything(),
    );
  });

  it('forwards the global --cwd into the voice options', async () => {
    const { run } = cli();
    await run('--cwd', '/tmp/somewhere', 'voice', '--status');
    expect(voice.runVoiceStatus).toHaveBeenCalledWith({ ...DEFAULTS, cwd: '/tmp/somewhere' }, expect.anything());
  });

  it('propagates the runner exit code, and leaves it alone when the run succeeded', async () => {
    voice.runVoiceStatus.mockResolvedValue(2);
    const { run } = cli();
    await run('voice', '--status');
    expect(process.exitCode).toBe(2);
  });
});

describe('lexicon voice: --seconds takes a positive number', () => {
  it.each(['0', '-3', 'abc'])('refuses --seconds %s before any runner runs', async (value) => {
    const { run } = cli();
    await expect(run('voice', '--seconds', value)).rejects.toThrow(/expected a positive number of seconds/);
    expect(voice.runVoice).not.toHaveBeenCalled();
  });

  it('accepts a fraction (0.5s is a real duration)', async () => {
    const { run } = cli();
    await run('voice', '--seconds', '0.5');
    expect(voice.runVoice).toHaveBeenCalledWith({ ...DEFAULTS, seconds: 0.5 }, expect.anything());
  });
});
