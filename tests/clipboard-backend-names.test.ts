import { describe, expect, it } from 'vitest';
import { CLIPBOARD_BACKEND_NAMES, createClipboardBackend, isClipboardBackendName, parseBackendName } from '../src/daemon/clipboard-backends.js';
import type { ClipboardExec, ClipboardBackendName } from '../src/daemon/clipboard-backends.js';

describe('--backend values', () => {
  it('accepts every documented backend name and nothing else', () => {
    for (const name of CLIPBOARD_BACKEND_NAMES) {
      expect(isClipboardBackendName(name)).toBe(true);
      expect(parseBackendName(name)).toBe(name);
    }
    expect(isClipboardBackendName('PBCOPY')).toBe(false);
    expect(isClipboardBackendName('')).toBe(false);
  });

  it('refuses an unknown name with a message that lists the valid ones', () => {
    expect(() => parseBackendName('xcopy')).toThrow(`unknown clipboard backend "xcopy"; expected one of: ${CLIPBOARD_BACKEND_NAMES.join(', ')}`);
  });
});

describe('createClipboardBackend', () => {
  it('builds the backend that carries the requested name, for every name', () => {
    const exec: ClipboardExec = async () => '';
    for (const name of CLIPBOARD_BACKEND_NAMES) {
      expect(createClipboardBackend(name, exec).name).toBe(name);
    }
  });

  it('runs the tool of the backend asked for, and writes the text on stdin', async () => {
    const calls: Array<{ cmd: string; stdin: string | undefined }> = [];
    const exec: ClipboardExec = async (cmd, _args, stdin) => {
      calls.push({ cmd, stdin });
      return '';
    };
    const expected: Record<Exclude<ClipboardBackendName, 'powershell'>, string> = { pbcopy: 'pbcopy', wl: 'wl-copy', xclip: 'xclip', xsel: 'xsel' };
    for (const [name, tool] of Object.entries(expected)) {
      calls.length = 0;
      await createClipboardBackend(name as ClipboardBackendName, exec).write('Ashlr.AI');
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual({ cmd: tool, stdin: 'Ashlr.AI' });
    }
  });

  it('runs the PowerShell the caller found (pwsh on a machine with only PowerShell 7)', async () => {
    const cmds: string[] = [];
    const exec: ClipboardExec = async (cmd) => {
      cmds.push(cmd);
      return 'hello';
    };
    const backend = createClipboardBackend('powershell', exec, 'pwsh');
    await backend.read();
    expect(cmds).toEqual(['pwsh']);
  });

  it('throws for a name outside the list instead of picking a default tool', () => {
    expect(() => createClipboardBackend('nope' as ClipboardBackendName)).toThrow('unknown clipboard backend: nope');
  });
});
