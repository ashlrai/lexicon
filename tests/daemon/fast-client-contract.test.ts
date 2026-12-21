/**
 * The wire contract of src/daemon/fast-client.ts between the `lexicon` bin and
 * the resident expander, pinned where tests/daemon/fast-client.test.ts (the
 * machine-wide suite) does not look: the fields cliReadContext compares, the
 * response shape tryFastRead accepts, and the request size cap. The daemon
 * declines a context it did not snapshot (a lexicon, config or color setting
 * that changed since it started), so the order and membership of the context
 * array is a protocol promise, not an implementation detail. Sockets here are
 * temporary paths only: the machine-wide address stays exclusive to the
 * machine-wide project.
 */
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cliReadContext, defaultExpanderSocketPath, tryFastRead } from '../../src/daemon/fast-client.js';
import { packageVersion } from '../../src/util/package.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A server that records requests and answers each with `response`. */
async function peer(response: string): Promise<{ path: string; requests: string[] }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lxf-contract-'));
  // Windows has no Unix sockets in the file system: there the expander listens
  // on a named pipe (see defaultExpanderSocketPath), so the peer does too, under
  // a name as private to this test as the temporary folder is elsewhere.
  const socketPath =
    process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}-peer` : path.join(dir, 'peer.sock');
  const requests: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    let buffered = '';
    socket.on('data', (chunk) => {
      buffered += String(chunk);
      if (!buffered.endsWith('\n')) return;
      requests.push(buffered);
      socket.write(response);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return { path: socketPath, requests };
}

const reply = (code: number, extra = '') => `{"ok":true,"stdout":"","stderr":"","code":${code}${extra}}\n`;

describe('cliReadContext is the daemon-compat fingerprint, field order included', () => {
  it('carries version, cwd, home, the four read-affecting env vars and TTY', () => {
    vi.stubEnv('LEXICON_PATH', '/x/lexicon.yaml');
    vi.stubEnv('XDG_CONFIG_HOME', '/x/config');
    vi.stubEnv('LEXICON_TRUST_ALL', '1');
    vi.stubEnv('NO_COLOR', '1');
    const context = JSON.parse(cliReadContext()) as unknown[];
    expect(context).toHaveLength(8);
    expect(context[0]).toBe(packageVersion(import.meta.url));
    expect(context[1]).toBe(process.cwd());
    expect(context[2]).toBe(os.homedir());
    expect(context.slice(3, 7)).toEqual(['/x/lexicon.yaml', '/x/config', '1', '1']);
    expect(typeof context[7]).toBe('boolean');
  });

  it('changes when a read-affecting variable changes, not for an unrelated one', () => {
    const before = cliReadContext();
    vi.stubEnv('LEXICON_PATH', '/x/other.yaml');
    expect(cliReadContext()).not.toBe(before);
    vi.unstubAllEnvs();
    const editor = cliReadContext();
    vi.stubEnv('EDITOR', 'emacs');
    expect(cliReadContext()).toBe(editor);
  });
});

describe('defaultExpanderSocketPath', () => {
  it('is a per-user named pipe on Windows, independent of the XDG env', () => {
    const expected = `\\\\.\\pipe\\lexicon-expander-${os.userInfo().username.replace(/[^\w.-]/g, '_')}`;
    for (const env of [{}, { XDG_RUNTIME_DIR: '/run/user/1' }, { XDG_STATE_HOME: '/s' }]) {
      expect(defaultExpanderSocketPath(env, 'win32', '/h')).toBe(expected);
    }
  });
});

describe('tryFastRead', () => {
  it('returns a result for exit codes 0 and 255, nothing outside the byte range', async () => {
    for (const code of [0, 255]) {
      const { path: socketPath } = await peer(reply(code));
      expect(await tryFastRead(['list'], socketPath), `code ${code}`).toEqual({ stdout: '', stderr: '', code });
    }
    for (const code of [-1, 256, 1.5]) {
      const { path: socketPath } = await peer(reply(code));
      expect(await tryFastRead(['list'], socketPath), `code ${code}`).toBeUndefined();
    }
  });

  it('accepts a response with fields it does not know yet', async () => {
    const { path: socketPath } = await peer(reply(0, ',"future":"field","nested":{"x":1}'));
    expect(await tryFastRead(['stats'], socketPath)).toEqual({ stdout: '', stderr: '', code: 0 });
  });

  it('reads one line: bytes after the first newline are not part of the document', async () => {
    const { path: socketPath } = await peer('{"ok":true,"stdout":"whole\\n","stderr":"","code":0}\nTRAILING-BYTES');
    expect(await tryFastRead(['path'], socketPath)).toEqual({ stdout: 'whole\n', stderr: '', code: 0 });
  });

  // Catches: with no daemon (the default: it is opt-in) every list, stats,
  // path and export opened a socket only to have the connect refused. The
  // socket is a file, so a missing one answers without a connect. Windows
  // listens on a named pipe, which only a connect can probe.
  it.skipIf(process.platform === 'win32')('answers a missing socket file without opening a socket', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lxf-contract-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const connect = vi.spyOn(net, 'connect');
    cleanups.push(async () => connect.mockRestore());
    expect(await tryFastRead(['list'], path.join(dir, 'absent.sock'))).toBeUndefined();
    expect(connect).not.toHaveBeenCalled();
    // A file a dead daemon left behind is still probed, and still falls back.
    const stale = path.join(dir, 'stale.sock');
    await fs.writeFile(stale, '');
    expect(await tryFastRead(['list'], stale)).toBeUndefined();
    expect(connect).toHaveBeenCalledTimes(1);
  });

  // Catches: an argv so large the request outgrew the cap must not hold the
  // socket open -- the CLI falls back instead of asking.
  it('never connects for a request past the 80 KB cap', async () => {
    const { path: socketPath, requests } = await peer(reply(0));
    const huge = ['list', '--query', 'q'.repeat(80_000)];
    expect(JSON.stringify({ op: 'cli-read', argv: huge }).length).toBeGreaterThan(80_000);
    expect(await tryFastRead(huge, socketPath)).toBeUndefined();
    expect(requests).toHaveLength(0);
  });
});
