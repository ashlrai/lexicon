import { describe, expect, it } from 'vitest';
import { defaultExec, defaultExecAsync } from '../src/cli/claude-settings.js';

const node = process.execPath;

describe('defaultExecAsync', () => {
  it('returns stdout like defaultExec', async () => {
    const args = ['-e', 'process.stdout.write("hi")'];
    expect(await defaultExecAsync(node, args)).toBe('hi');
    expect(defaultExec(node, args)).toBe('hi');
  });

  it('folds the first lines of stderr into the error, as defaultExec does', async () => {
    const args = ['-e', 'console.error("why\\nit\\nfailed\\nnot this"); process.exit(3)'];
    const sync = (() => {
      try {
        defaultExec(node, args);
      } catch (err) {
        return (err as Error).message;
      }
      return '';
    })();
    const asyncErr = await defaultExecAsync(node, args).catch((err: Error) => err.message);
    expect(asyncErr.endsWith(': why it failed')).toBe(true);
    expect(asyncErr).toBe(sync);
  });

  it('rejects with ENOENT for a missing binary', async () => {
    await expect(defaultExecAsync('lexicon-no-such-binary', [])).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not wait on stdin', async () => {
    expect(await defaultExecAsync(node, ['-e', 'process.stdin.on("end",()=>process.stdout.write("eof")).resume()'])).toBe('eof');
  });
});
