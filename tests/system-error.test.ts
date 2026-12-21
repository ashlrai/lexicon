/**
 * src/cli/system-error.ts: the errno translation the CLI, the MCP tools and
 * the local API share. The fs and spawn cases are covered in
 * cli-error-hints.test.ts through io.ts's re-export; this file covers the
 * socket errors, whose Node text has no comma, so `serve --port 1` used to
 * lead with `listen EACCES: permission denied 127.0.0.1:1`.
 */
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { commandFailure } from '../src/cli/claude-settings.js';
import { actionableError } from '../src/util/errors.js';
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

/** What execFileSync throws for a program that is missing or was cut off at its timeout. */
function spawnSyncError(code: string, bin: string): Error {
  return Object.assign(new Error(`spawnSync ${bin} ${code}`), { code, syscall: `spawnSync ${bin}`, path: bin, errno: -2 });
}

// Catches: `lexicon install claude --apply` without claude on PATH printed
// only `failed: spawnSync claude ENOENT`, and a claude that hung read as a
// lexicon bug (`spawnSync claude ETIMEDOUT` fell through to the bug-report hint).
describe('a subprocess that was cut off at its timeout', () => {
  it('says which program stopped answering and what to do', () => {
    const err = spawnSyncError('ETIMEDOUT', 'claude');
    expect(systemErrorMessage(err)).toBe('could not start claude: it did not finish in time (ETIMEDOUT)');
    expect(systemErrorHint(err)).toContain('claude stopped answering');
    expect(systemErrorHint(err)).toContain('run it yourself');
  });
});

describe('commandFailure (a failed `claude` call)', () => {
  it('reads a missing program as its fix alone', () => {
    const text = commandFailure(spawnSyncError('ENOENT', 'claude'));
    expect(text).toBe('claude is not installed or is not on PATH: install it (or add the folder holding it to PATH), then run the command again');
    expect(text).not.toContain('spawnSync');
  });

  it('names a hung program', () => {
    expect(commandFailure(spawnSyncError('ETIMEDOUT', 'claude'))).toContain('claude stopped answering and was cut off');
  });

  it("keeps a failing tool's own words and the step the error carries", () => {
    const err = actionableError('Command failed: claude mcp add: config is corrupted', 'run the failed command yourself, then run the lexicon command again');
    expect(commandFailure(err)).toBe('Command failed: claude mcp add: config is corrupted; run the failed command yourself, then run the lexicon command again');
  });

  it('leaves a plain error as its message', () => {
    expect(commandFailure(new Error('boom'))).toBe('boom');
  });
});
