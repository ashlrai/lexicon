/**
 * The real process runner under every clipboard backend
 * (`defaultClipboardExec`) and the check a forced `--backend` goes through
 * (`checkClipboardBackend`). The backend tests in daemon.test.ts inject a fake
 * exec; these spawn real processes (this Node, standing in for pbpaste,
 * xclip and friends), because the contract is about processes: what a read
 * returns, when a read is too large or hung, that a failure says why, and that
 * a write returns as soon as the tool exits even if it forked a child that
 * keeps the pipes open (what `xclip -i` does).
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ExecError,
  MAX_CLIPBOARD_READ_BYTES,
  MAX_CLIPBOARD_WRITE_STDERR_BYTES,
  checkClipboardBackend,
  defaultClipboardExec,
  isClipboardTimeout,
  isClipboardTooLarge,
} from '../src/daemon/clipboard-backends.js';
import { isEnoent, nextStepOf } from '../src/util/errors.js';

const NODE = process.execPath;
const script = (src: string): string[] => ['-e', src];

describe('defaultClipboardExec: reads', () => {
  it('returns what the tool printed, decoded as UTF-8', async () => {
    const text = 'Ashlr.AI ships Lexicon — café \u{1F680}';
    expect(await defaultClipboardExec(NODE, script(`process.stdout.write(${JSON.stringify(text)})`))).toBe(text);
  });

  it('passes the given env to the tool', async () => {
    const out = await defaultClipboardExec(NODE, script('process.stdout.write(process.env.LEXICON_CLIP_PROBE ?? "unset")'), undefined, {
      env: { ...process.env, LEXICON_CLIP_PROBE: 'seen' },
    });
    expect(out).toBe('seen');
  });

  it('rejects a non-zero exit with an ExecError that carries the exit code and stderr', async () => {
    const err = await defaultClipboardExec(NODE, script('process.stderr.write("Nothing is copied\\n"); process.exit(1)')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExecError);
    expect((err as ExecError).exitCode).toBe(1);
    expect((err as ExecError).stderr).toBe('Nothing is copied\n');
    expect((err as ExecError).message).toBe(`${NODE} exited with code 1: Nothing is copied`);
  });

  it('keeps at most MAX_CLIPBOARD_WRITE_STDERR_BYTES of a flood of stderr', async () => {
    const err = await defaultClipboardExec(NODE, script('process.stderr.write("x".repeat(200000)); process.exitCode = 2')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExecError);
    expect((err as ExecError).stderr.length).toBe(MAX_CLIPBOARD_WRITE_STDERR_BYTES);
  });

  it('stops a clipboard over MAX_CLIPBOARD_READ_BYTES with ClipboardTooLargeError, not a truncated read', async () => {
    const err = await defaultClipboardExec(NODE, script(`process.stdout.write("a".repeat(${MAX_CLIPBOARD_READ_BYTES + 1}))`)).catch((e: unknown) => e);
    expect(isClipboardTooLarge(err)).toBe(true);
  });

  it('accepts a clipboard of exactly MAX_CLIPBOARD_READ_BYTES', async () => {
    const out = await defaultClipboardExec(NODE, script(`process.stdout.write("a".repeat(${MAX_CLIPBOARD_READ_BYTES}))`));
    expect(out.length).toBe(MAX_CLIPBOARD_READ_BYTES);
  });

  it('kills a hung tool at the timeout and rejects with ClipboardTimeoutError', async () => {
    const started = Date.now();
    const err = await defaultClipboardExec(NODE, script('setTimeout(() => {}, 60000)'), undefined, { timeoutMs: 300 }).catch((e: unknown) => e);
    expect(isClipboardTimeout(err)).toBe(true);
    expect((err as Error).message).toMatch(/did not finish within 300 ms/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('also takes the timeout as a bare number (the older call shape)', async () => {
    const err = await defaultClipboardExec(NODE, script('setTimeout(() => {}, 60000)'), undefined, 200).catch((e: unknown) => e);
    expect(isClipboardTimeout(err)).toBe(true);
  });

  it('rejects with ENOENT for a tool that is not installed', async () => {
    const err = await defaultClipboardExec('lexicon-no-such-clipboard-tool', []).catch((e: unknown) => e);
    expect(isEnoent(err)).toBe(true);
  });
});

describe('defaultClipboardExec: writes', () => {
  it('delivers the payload on stdin and resolves to an empty string', async () => {
    const text = 'corrected: Ashlr.AI é\n';
    // The tool echoes its stdin back on stderr and fails, so the test can see what it received.
    const echo = 'let d="";process.stdin.setEncoding("utf8");process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{process.stderr.write(d);process.exit(d===' + JSON.stringify(text) + '?0:9)})';
    expect(await defaultClipboardExec(NODE, script(echo), text)).toBe('');
  });

  it('names why a refused write failed, from its stderr', async () => {
    const err = await defaultClipboardExec(NODE, script('process.stdin.resume(); process.stdin.on("end", () => { process.stderr.write("Error: target STRING not available\\n"); process.exit(1); })'), 'x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExecError);
    expect((err as ExecError).message).toMatch(/exited with code 1: Error: target STRING not available/);
  });

  it('returns when the tool exits even though a forked child still holds its pipes (xclip -i)', async () => {
    // The parent forks a detached child that inherits stderr, records its PID
    // and exits 0 at once. Waiting for pipes to close would hold the call until
    // the grandchild exits (or hits the clipboard timeout); asserting the
    // grandchild is still alive when defaultClipboardExec resolves proves it
    // returned on parent exit without relying on wall-clock timing.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-clip-fork-'));
    const pidFile = path.join(dir, 'child.pid');
    const forker = [
      'const { spawn } = require("node:child_process");',
      'const { writeFileSync } = require("node:fs");',
      'process.stdin.resume();',
      'process.stdin.on("end", () => {',
      '  const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: ["ignore", "ignore", "inherit"], detached: true });',
      `  writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`,
      '  c.unref();',
      '  process.exit(0);',
      '});',
    ].join('\n');
    let childPid: number | undefined;
    try {
      await expect(defaultClipboardExec(NODE, script(forker), 'payload')).resolves.toBe('');
      childPid = Number((await fs.readFile(pidFile, 'utf8')).trim());
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      expect(() => process.kill(childPid!, 0)).not.toThrow();
    } finally {
      if (childPid !== undefined) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe('checkClipboardBackend (a forced --backend)', () => {
  const which = (...present: string[]) => async (bin: string): Promise<boolean> => present.includes(bin);

  it('accepts a backend whose tools are all on PATH', async () => {
    await expect(checkClipboardBackend('pbcopy', which('pbpaste', 'pbcopy'))).resolves.toBeUndefined();
    await expect(checkClipboardBackend('xclip', which('xclip'))).resolves.toBeUndefined();
  });

  it('names every missing tool and how to install it', async () => {
    const missing = await checkClipboardBackend('wl', which()).then(() => new Error('expected a refusal'), (e: unknown) => e as Error);
    expect(missing.message).toBe('--backend wl: wl-paste and wl-copy not found on PATH (install it: sudo apt install wl-clipboard)');
    expect(nextStepOf(missing)).toContain('lexicon daemon --which');
    await expect(checkClipboardBackend('pbcopy', which('pbpaste'))).rejects.toThrow(
      '--backend pbcopy: pbcopy not found on PATH (it ships with macOS; check your PATH)',
    );
    await expect(checkClipboardBackend('xsel', which('xclip'))).rejects.toThrow(/xsel not found on PATH \(install it: sudo apt install xsel\)/);
  });

  it('accepts powershell when only PowerShell 7 (pwsh) is installed, and names both when neither is', async () => {
    await expect(checkClipboardBackend('powershell', which('pwsh'))).resolves.toBeUndefined();
    await expect(checkClipboardBackend('powershell', which())).rejects.toThrow('--backend powershell: powershell and pwsh not found on PATH');
  });
});
