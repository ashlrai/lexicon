/**
 * Behavior contract for src/daemon/fast-client.ts: the CLI's probe of the
 * resident expander. The promise is that a missing, old, broken, slow or
 * hostile daemon is invisible: tryFastRead answers undefined and the caller
 * runs the direct path. Driven against a real local socket.
 */
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cliReadContext, defaultExpanderSocketPath, tryFastRead } from '../src/daemon/fast-client.js';

describe('defaultExpanderSocketPath', () => {
  it('prefers an absolute XDG_RUNTIME_DIR', () => {
    expect(defaultExpanderSocketPath({ XDG_RUNTIME_DIR: '/run/user/1' }, 'linux', '/home/u')).toBe('/run/user/1/lexicon/expander.sock');
  });

  it('ignores a blank or relative XDG_RUNTIME_DIR and uses the state dir under home', () => {
    for (const XDG_RUNTIME_DIR of ['', '  ', 'relative/run']) {
      const p = defaultExpanderSocketPath({ XDG_RUNTIME_DIR }, 'linux', '/home/u');
      expect(path.isAbsolute(p)).toBe(true);
      expect(p).toBe('/home/u/.local/state/lexicon/expander.sock');
    }
  });

  it('honours an absolute XDG_STATE_HOME when there is no runtime dir', () => {
    expect(defaultExpanderSocketPath({ XDG_STATE_HOME: '/state' }, 'darwin', '/home/u')).toBe('/state/lexicon/expander.sock');
  });

  it('is a per-user named pipe on Windows, with nothing a pipe name cannot hold', () => {
    const p = defaultExpanderSocketPath({}, 'win32', 'C:\\Users\\u');
    expect(p.startsWith('\\\\.\\pipe\\lexicon-expander-')).toBe(true);
    expect(p.slice('\\\\.\\pipe\\'.length)).toMatch(/^[\w.-]+$/);
  });
});

describe('cliReadContext', () => {
  it('is stable, and changes with the settings that change what a read prints', () => {
    const saved = process.env.LEXICON_PATH;
    try {
      delete process.env.LEXICON_PATH;
      const base = cliReadContext();
      expect(cliReadContext()).toBe(base);
      process.env.LEXICON_PATH = '/somewhere/else.yaml';
      expect(cliReadContext()).not.toBe(base);
    } finally {
      if (saved === undefined) delete process.env.LEXICON_PATH;
      else process.env.LEXICON_PATH = saved;
    }
  });
});

describe('tryFastRead', () => {
  let dir: string;
  let sock: string;
  let server: net.Server | undefined;

  beforeEach(async () => {
    // short path: unix socket paths are limited to ~100 bytes
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lxfc-'));
    sock = path.join(dir, 's');
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** A daemon that answers each connection with `respond(request line, socket)`. */
  async function listen(respond: (line: string, socket: net.Socket) => void): Promise<string[]> {
    const seen: string[] = [];
    server = net.createServer((socket) => {
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('error', () => undefined);
      socket.on('data', (c: string) => {
        buf += c;
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        seen.push(buf.slice(0, nl));
        respond(buf.slice(0, nl), socket);
      });
    });
    await new Promise<void>((resolve) => server!.listen(sock, resolve));
    return seen;
  }

  it('returns the daemon\'s stdout, stderr and exit code, after sending op cli-read with argv and context', async () => {
    const seen = await listen((_l, s) => s.end(`${JSON.stringify({ ok: true, stdout: 'hi\n', stderr: 'warn\n', code: 3 })}\n`));
    expect(await tryFastRead(['list', '--json'], sock, 2000)).toEqual({ stdout: 'hi\n', stderr: 'warn\n', code: 3 });
    expect(JSON.parse(seen[0])).toEqual({ op: 'cli-read', argv: ['list', '--json'], context: cliReadContext() });
  });

  it('answers undefined for a command that must not be fast-read, without touching the socket', async () => {
    const seen = await listen((_l, s) => s.end());
    expect(await tryFastRead(['add', 'x'], sock, 500)).toBeUndefined();
    expect(await tryFastRead(['list', '--out', 'f'], sock, 500)).toBeUndefined();
    expect(seen).toEqual([]);
  });

  it('answers undefined when no daemon is listening', async () => {
    expect(await tryFastRead(['list'], path.join(dir, 'missing'), 500)).toBeUndefined();
  });

  it('answers undefined for a socket file nobody listens on (a stale daemon)', async () => {
    await fs.writeFile(sock, '');
    expect(await tryFastRead(['list'], sock, 500)).toBeUndefined();
  });

  it('answers undefined for an error reply, bad JSON, or an out-of-range exit code', async () => {
    const replies = [
      { ok: false, error: 'CLI read context or command not supported' },
      { ok: true, stdout: 'x', stderr: '', code: 256 },
      { ok: true, stdout: 'x', stderr: '', code: -1 },
      { ok: true, stdout: 'x', stderr: '', code: 1.5 },
      { ok: true, stdout: 1, stderr: '', code: 0 },
      { ok: 'yes', stdout: '', stderr: '', code: 0 },
      'not an object',
    ];
    let i = 0;
    await listen((_l, s) => s.end(`${JSON.stringify(replies[i++])}\n`));
    for (let n = 0; n < replies.length; n++) expect(await tryFastRead(['stats'], sock, 2000), `reply ${n}`).toBeUndefined();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    await fs.rm(sock, { force: true });
    await listen((_l, s) => s.end('{not json\n'));
    expect(await tryFastRead(['stats'], sock, 2000)).toBeUndefined();
  });

  it('answers undefined when the daemon closes without a full line', async () => {
    await listen((_l, s) => s.end(JSON.stringify({ ok: true, stdout: '', stderr: '', code: 0 })));
    expect(await tryFastRead(['path'], sock, 2000)).toBeUndefined();
  });

  it('gives up at its total deadline even if the daemon trickles bytes', async () => {
    let timer: NodeJS.Timeout | undefined;
    await listen((_l, s) => {
      timer = setInterval(() => s.write('x'), 10);
      s.on('close', () => clearInterval(timer));
    });
    const started = Date.now();
    expect(await tryFastRead(['list'], sock, 150)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1500);
    clearInterval(timer);
  });

  it('gives up when the daemon never answers', async () => {
    await listen(() => undefined);
    const started = Date.now();
    expect(await tryFastRead(['export', 'claude-md'], sock, 100)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('does not send a request over 80,000 characters', async () => {
    const seen = await listen((_l, s) => s.end());
    expect(await tryFastRead(['export', 'x'.repeat(90_000)], sock, 500)).toBeUndefined();
    expect(seen).toEqual([]);
  });

  it('never throws, even for an unusable socket path', async () => {
    await expect(tryFastRead(['list'], '\0bad', 100)).resolves.toBeUndefined();
  });
});
