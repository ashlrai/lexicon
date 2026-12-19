/**
 * src/cli/system-error.ts: the errno translation the CLI, the MCP tools and
 * the local API share. The fs and spawn cases are covered in
 * cli-error-hints.test.ts through io.ts's re-export; this file covers the
 * socket errors, whose Node text has no comma, so `serve --port 1` used to
 * lead with `listen EACCES: permission denied 127.0.0.1:1`.
 */
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { systemErrorHint, systemErrorMessage } from '../src/cli/system-error.js';
import * as io from '../src/cli/io.js';

/** The error Node raises for a socket that could not listen or connect, built the way node:net builds it. */
function socketError(syscall: 'listen' | 'connect', code: string, address: string, port: number | undefined, message: string): Error {
  return Object.assign(new Error(message), { code, syscall, address, ...(port === undefined ? {} : { port }) });
}

describe('systemErrorMessage for sockets', () => {
  it('says which address could not be bound, and why', () => {
    expect(systemErrorMessage(socketError('listen', 'EACCES', '127.0.0.1', 1, 'listen EACCES: permission denied 127.0.0.1:1'))).toBe(
      'could not listen on 127.0.0.1:1: permission denied (EACCES)',
    );
    expect(systemErrorMessage(socketError('listen', 'EADDRINUSE', '127.0.0.1', 41733, 'listen EADDRINUSE: address already in use 127.0.0.1:41733'))).toBe(
      'could not listen on 127.0.0.1:41733: address already in use (EADDRINUSE)',
    );
  });

  it('names a Unix socket path whole, spaces included (Node reports port -1)', () => {
    const sock = '/tmp/my dir/expander.sock';
    expect(systemErrorMessage(socketError('listen', 'EADDRINUSE', sock, -1, `listen EADDRINUSE: address already in use ${sock}`))).toBe(
      `could not listen on ${sock}: address already in use (EADDRINUSE)`,
    );
  });

  it('gives a refused connection a reason, though Node names none', () => {
    expect(systemErrorMessage(socketError('connect', 'ECONNREFUSED', '127.0.0.1', 41733, 'connect ECONNREFUSED 127.0.0.1:41733'))).toBe(
      'could not connect to 127.0.0.1:41733: connection refused (ECONNREFUSED)',
    );
  });

  it('leaves a message lexicon already rewrote alone, even when the error keeps its code', () => {
    const rewritten = socketError('listen', 'EADDRINUSE', '127.0.0.1', 41733, 'port 41733 is already in use');
    expect(systemErrorMessage(rewritten)).toBeUndefined();
    // A code that does not match the text is not guessed at either.
    expect(systemErrorMessage(socketError('listen', 'EACCES', '127.0.0.1', 1, 'listen EADDRINUSE: address already in use 127.0.0.1:1'))).toBeUndefined();
  });

  it('reads a real failed bind the same way, with the port step', async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const { port } = blocker.address() as net.AddressInfo;
    const second = net.createServer();
    try {
      const err = await new Promise<Error>((resolve) => second.once('error', resolve).listen(port, '127.0.0.1'));
      expect(systemErrorMessage(err)).toBe(`could not listen on 127.0.0.1:${port}: address already in use (EADDRINUSE)`);
      expect(systemErrorHint(err)).toContain(`lsof -i :${port}`);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('is the same function io.ts re-exports, so the CLI and the other surfaces cannot drift', () => {
    expect(io.systemErrorMessage).toBe(systemErrorMessage);
    expect(io.systemErrorHint).toBe(systemErrorHint);
  });
});
