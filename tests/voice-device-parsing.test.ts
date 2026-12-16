import { describe, expect, it } from 'vitest';
import { formatDeviceList, parseDshowDevices, pickDevice } from '../src/voice/devices.js';
import type { AudioDevice } from '../src/voice/devices.js';

describe('parseDshowDevices: the Windows microphones a user can pick from', () => {
  it('reads the legacy ffmpeg layout, where a header names the section and names are bare', () => {
    const legacy = [
      '[dshow @ 0001] DirectShow video devices',
      '[dshow @ 0001]  "Integrated Camera"',
      '[dshow @ 0001] DirectShow audio devices',
      '[dshow @ 0001]  "Microphone Array (Realtek(R) Audio)"',
      '[dshow @ 0001]     Alternative name "@device_cm_{33D9}\\wave_{1}"',
      '[dshow @ 0001]  "Headset Microphone (USB)"',
    ].join('\r\n');
    const devices = parseDshowDevices(legacy);
    expect(devices.map((d) => d.name)).toEqual(['Microphone Array (Realtek(R) Audio)', 'Headset Microphone (USB)']);
    // Numbered from zero by position among audio devices, never counting the camera.
    expect(devices.map((d) => d.index)).toEqual([0, 1]);
    expect(devices.every((d) => d.backend === 'dshow' && d.id === d.name)).toBe(true);
  });

  it('skips bare names that sit under the video header and tagged video devices', () => {
    const out = ['[dshow @ 1] DirectShow video devices', '[dshow @ 1]  "Webcam"', '[dshow @ 1] "Other Cam" (video)'].join('\n');
    expect(parseDshowDevices(out)).toEqual([]);
  });

  it('returns nothing for output that lists no devices', () => {
    expect(parseDshowDevices('')).toEqual([]);
    expect(parseDshowDevices('dummy: Immediate exit requested')).toEqual([]);
  });
});

describe('formatDeviceList and pickDevice with ten or more devices', () => {
  const many: AudioDevice[] = Array.from({ length: 11 }, (_, i) => ({ index: i, name: `Mic ${i}`, id: `hw:${i},0`, backend: 'alsa' }));

  it('right-aligns indexes so the names line up, and shows the id when it differs from the name', () => {
    const lines = formatDeviceList(many).trimEnd().split('\n');
    expect(lines[0]).toBe('[ 0] Mic 0  (hw:0,0)');
    expect(lines[10]).toBe('[10] Mic 10  (hw:10,0)');
  });

  it('picks by number as an index, not as a name substring', () => {
    expect(pickDevice(many, '1')?.name).toBe('Mic 1');
    expect(pickDevice(many, '10')?.name).toBe('Mic 10');
    expect(pickDevice(many, '11')).toBeUndefined();
  });

  it('prefers an exact name over a substring match', () => {
    const devices: AudioDevice[] = [
      { index: 0, name: 'USB Microphone Pro', id: ':0', backend: 'avfoundation' },
      { index: 1, name: 'USB Microphone', id: ':1', backend: 'avfoundation' },
    ];
    expect(pickDevice(devices, ' usb microphone ')?.index).toBe(1);
  });
});
