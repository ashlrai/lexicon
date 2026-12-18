/**
 * The lexicon-mcp entry (src/mcp/server.ts): `run` answers --version/--help
 * via `cliFlagOutput` without starting the stdio server; `main` connects
 * StdioServerTransport and stays up until the host closes stdin (pinned in
 * mcp-stdin-eof.test.ts) or a signal arrives. MCP hosts stop servers with
 * SIGTERM/SIGINT: shutdown must exit 0, not the signal's 143/130 or a hang.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { cliFlagOutput, run } from '../src/mcp/server.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const posix = process.platform !== 'win32';

const VERSION = /^\d+\.\d+\.\d+/;
const USAGE = /^Usage: lexicon-mcp \[--version\] \[--help\]/;

describe('cliFlagOutput', () => {
  it.each([
    [['--version'], VERSION],
    [['-v'], VERSION],
    [['--help'], USAGE],
    [['-h'], USAGE],
  ])('answers %s without starting the server', (argv, expected) => {
    expect(cliFlagOutput(argv)).toMatch(expected);
  });

  it('recognizes the flags anywhere in argv', () => {
    expect(cliFlagOutput(['--mcp-config', 'x', '-h'])).toMatch(USAGE);
    expect(cliFlagOutput(['ignored', '--version'])).toMatch(VERSION);
  });

  it('prefers version when both flags appear', () => {
    expect(cliFlagOutput(['--help', '--version'])).toMatch(VERSION);
    expect(cliFlagOutput(['--version', '--help'])).toMatch(VERSION);
  });

  it('returns undefined (the server runs) for no or other arguments', () => {
    expect(cliFlagOutput([])).toBeUndefined();
    expect(cliFlagOutput(['--transport', 'sse'])).toBeUndefined();
    // Exact matches only: -vh is neither flag.
    expect(cliFlagOutput(['-vh'])).toBeUndefined();
  });
});

describe('run', () => {
  it('prints the flag answer and returns without connecting a transport', async () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((s: unknown) => {
      writes.push(String(s));
      return true;
    });
    try {
      await run(['--version']);
    } finally {
      spy.mockRestore();
    }
    expect(writes.join('')).toMatch(VERSION);
    expect(writes.join('')).toMatch(/\n$/);
    expect(writes.join('')).not.toContain('server started');
  });
});

// Windows has no POSIX signals; child.kill there terminates outright.
describe.skipIf(!posix)('signal shutdown', () => {
  async function signalled(signal: 'SIGINT' | 'SIGTERM'): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    const home = await mkdtemp(join(tmpdir(), 'lexicon-mcp-sig-'));
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/mcp/server.ts'], {
      cwd: ROOT,
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        LEXICON_PATH: join(home, '.config/lexicon/lexicon.yaml'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    try {
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, sig) => resolve({ code, signal: sig }));
      });
      let stderr = '';
      await Promise.race([
        new Promise<void>((resolve) => {
          child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
            if (stderr.includes('server started (stdio)')) resolve();
          });
        }),
        exited.then(() => Promise.reject(new Error(`server exited before startup: ${stderr}`))),
        delay(20_000).then(() => Promise.reject(new Error('server did not start within 20s'))),
      ]);
      child.stdout.resume();
      child.kill(signal);
      return await Promise.race([
        exited,
        delay(10_000).then(() => Promise.reject(new Error(`server did not exit on ${signal} within 10s`))),
      ]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await rm(home, { recursive: true, force: true });
    }
  }

  it('SIGTERM shuts the server down with exit code 0', async () => {
    expect(await signalled('SIGTERM')).toEqual({ code: 0, signal: null });
  });

  it('SIGINT shuts the server down with exit code 0', async () => {
    expect(await signalled('SIGINT')).toEqual({ code: 0, signal: null });
  });
});
