/**
 * defaultServeExec: the runner `lexicon serve --install/--uninstall` uses for
 * launchctl, systemctl and schtasks. It must report what a process printed and
 * how it ended, and never throw or hang when the program is missing.
 */
import { describe, expect, it } from 'vitest';
import { defaultServeExec } from '../src/cli/cmd-serve.js';

describe('defaultServeExec', () => {
  it('collects stdout, stderr and a zero exit code, passing arguments without a shell', async () => {
    const r = await defaultServeExec(process.execPath, ['-e', 'process.stdout.write(process.argv[1]); process.stderr.write("warn")', '$HOME; echo injected']);
    expect(r).toEqual({ code: 0, stdout: '$HOME; echo injected', stderr: 'warn' });
  });

  it('reports a non-zero exit code together with what the process wrote', async () => {
    const r = await defaultServeExec(process.execPath, ['-e', 'process.stderr.write("boom"); process.exit(3)']);
    expect(r.code).toBe(3);
    expect(r.stderr).toBe('boom');
  });

  it('resolves with a null code and a reason when the program does not exist', async () => {
    const r = await defaultServeExec('lexicon-no-such-program-xyz', []);
    expect(r.code).toBeNull();
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/ENOENT/);
  });
});
