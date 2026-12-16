import { describe, expect, it } from 'vitest';
import { listAudioDevices } from '../src/voice/devices.js';
import type { ExecResult, VoiceExec } from '../src/voice/process.js';

type Call = { cmd: string; args: readonly string[] };
function fakeExec(answer: (cmd: string, args: readonly string[]) => Partial<ExecResult> | Error): { exec: VoiceExec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: VoiceExec = async (cmd, args) => {
    calls.push({ cmd, args });
    const r = answer(cmd, args);
    if (r instanceof Error) throw r;
    return { code: 0, stdout: '', stderr: '', ...r };
  };
  return { exec, calls };
}

const ARECORD = 'card 1: Device [USB Audio], device 0: USB Audio [USB Audio]\n';

describe('listAudioDevices: which devices a user is shown, per platform', () => {
  it('macOS: reads the audio block even though ffmpeg exits non-zero after listing', async () => {
    const { exec, calls } = fakeExec(() => ({
      code: 1,
      stderr: '[AVFoundation indev @ 0x1] AVFoundation video devices:\n[AVFoundation indev @ 0x1] [0] Camera\n[AVFoundation indev @ 0x1] AVFoundation audio devices:\n[AVFoundation indev @ 0x1] [0] Studio Mic\n',
    }));
    const devices = await listAudioDevices({ platform: 'darwin', ffmpeg: 'ffmpeg', exec });
    expect(devices).toEqual([{ index: 0, name: 'Studio Mic', id: ':0', backend: 'avfoundation' }]);
    expect(calls[0].args).toContain('avfoundation');
  });

  it('Windows: lists dshow audio devices only', async () => {
    const { exec } = fakeExec(() => ({ code: 1, stderr: '[dshow @ 0x1] "Webcam" (video)\n[dshow @ 0x1] "Microphone (Realtek)" (audio)\n' }));
    const devices = await listAudioDevices({ platform: 'win32', ffmpeg: 'ffmpeg', exec });
    expect(devices.map((d) => d.name)).toEqual(['Microphone (Realtek)']);
  });

  it('Linux: prefers pulse sources and leaves out monitors', async () => {
    const { exec, calls } = fakeExec(() => ({ stdout: 'Auto-detected sources for pulse:\n* alsa_input.usb-mic [USB Mic]\n  alsa_output.pci.monitor [Monitor of Speakers]\n' }));
    const devices = await listAudioDevices({ platform: 'linux', ffmpeg: 'ffmpeg', exec });
    expect(devices).toEqual([{ index: 0, name: 'USB Mic', id: 'alsa_input.usb-mic', backend: 'pulse' }]);
    expect(calls.map((c) => c.cmd)).toEqual(['ffmpeg']);
  });

  it('Linux: falls back to arecord when pulse fails or lists nothing', async () => {
    for (const pulse of [{ code: 1 }, { code: 0, stdout: 'Auto-detected sources for pulse:\n' }] as const) {
      const { exec } = fakeExec((cmd) => (cmd === 'arecord' ? { stdout: ARECORD } : pulse));
      expect(await listAudioDevices({ platform: 'linux', ffmpeg: 'ffmpeg', exec })).toEqual([
        { index: 0, name: 'USB Audio (USB Audio)', id: 'hw:1,0', backend: 'alsa' },
      ]);
    }
  });

  it('Linux: no pulse and no arecord is an empty list, not an error', async () => {
    const { exec } = fakeExec((cmd) => (cmd === 'arecord' ? new Error('spawn arecord ENOENT') : { code: 1 }));
    expect(await listAudioDevices({ platform: 'linux', ffmpeg: 'ffmpeg', exec })).toEqual([]);
  });
});
