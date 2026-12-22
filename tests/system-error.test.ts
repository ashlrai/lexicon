/**
 * src/cli/system-error.ts: the errno translation the CLI, the MCP tools and
 * the local API share. The fs and spawn cases are covered in
 * cli-error-hints.test.ts through io.ts's re-export; this file covers the
 * socket errors, whose Node text has no comma, so `serve --port 1` used to
 * lead with `listen EACCES: permission denied 127.0.0.1:1`.
 */
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { commandFailure } from '../src/cli/claude-settings.js';
import { actionableError } from '../src/util/errors.js';
import { systemErrorHint, systemErrorMessage } from '../src/cli/system-error.js';
import * as io from '../src/cli/io.js';
import { unreadableLexiconFix } from '../src/cli/lexicon-edit-hint.js';
import { withLexiconFix } from '../src/mcp/shared.js';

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

// Catches: an import file that could not be read, and an `export --out` folder
// that could not be written, were told to point LEXICON_PATH somewhere else
// and run lexicon doctor. Neither touches a file the user named themselves.
describe('systemErrorHint: LEXICON_PATH is offered only for the lexicon\'s own files', () => {
  afterEach(() => vi.unstubAllEnvs());
  const fsError = (code: string, file: string, syscall = 'open'): Error =>
    Object.assign(new Error(`${code}: boom, ${syscall} '${file}'`), { code, syscall, path: file });

  it.each([
    ['EACCES', /^permission denied: make that path readable and writable by you \(chmod u\+rw .*terms\.csv\), then run the command again$/],
    ['EPERM', /\(chmod u\+rw .*terms\.csv\), or pass a path you own, then run the command again$/],
    ['EROFS', /^that location is read-only: pass a path on a writable volume \(your home directory works\), or remount it writable$/],
    ['ENOTDIR', /: fix the path \(ls -ld .*\), then run the command again$/],
    ['EISDIR', /: pass a file path \(ls .*terms\.csv lists what is in the folder\)$/],
    ['ELOOP', /\(rm .*terms\.csv\), or pass the path of the real file$/],
    ['ENAMETOOLONG', /^that path is too long: use a shorter path, then run the command again$/],
  ])('%s on a file the user named leaves the lexicon out of it', async (code, expected) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-syserr-'));
    vi.stubEnv('LEXICON_PATH', path.join(dir, 'config', 'lexicon.yaml'));
    try {
      const file = path.join(dir, 'terms.csv');
      await fs.writeFile(file, '');
      const hint = io.systemErrorHint(fsError(code, file));
      expect(hint).toMatch(expected);
      expect(hint).not.toMatch(/LEXICON_PATH|lexicon doctor/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('a folder the user named that cannot take a new file is not a lexicon problem either', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-syserr-'));
    vi.stubEnv('LEXICON_PATH', path.join(dir, 'config', 'lexicon.yaml'));
    try {
      const hint = io.systemErrorHint(fsError('EACCES', path.join(dir, 'out', 'x.json.123.tmp')));
      expect(hint).toMatch(/^permission denied creating a file in .*out: make that folder writable by you \(chmod u\+w .*out\), or pass a path in a folder you own, then run the command again$/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps LEXICON_PATH for the lexicon, its lock, and the state files beside it', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-syserr-'));
    const lexicon = path.join(dir, 'config', 'words.yaml');
    await fs.mkdir(path.dirname(lexicon));
    vi.stubEnv('LEXICON_PATH', lexicon);
    try {
      // Beside the file LEXICON_PATH names, whatever it is called (trust.json, the pending queue).
      await fs.writeFile(path.join(dir, 'config', 'trust.json'), '{}');
      expect(io.systemErrorHint(fsError('EACCES', path.join(dir, 'config', 'trust.json')))).toContain('or point LEXICON_PATH at a file you own; check with: lexicon doctor');
      expect(io.systemErrorHint(fsError('EACCES', `${lexicon}.lock`))).toContain('or point LEXICON_PATH at a file in a folder you own');
      // A lexicon.yaml anywhere (a store given an explicit path) still reads as the lexicon.
      expect(io.systemErrorHint(fsError('EROFS', path.join(dir, 'elsewhere', 'lexicon.yaml')))).toContain('export LEXICON_PATH=~/.config/lexicon/lexicon.yaml');
      // No path on the error: unchanged, the placeholder and the lexicon advice both stay.
      expect(io.systemErrorHint(Object.assign(new Error('EACCES: boom'), { code: 'EACCES' }))).toBe(
        'permission denied: make that path readable and writable by you (chmod u+rw <file>), or point LEXICON_PATH at a file you own; check with: lexicon doctor',
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

// Catches: "make that path readable" named no command, on the CLI and over MCP alike.
describe('a lexicon that cannot be read at all', () => {
  const denied = (file: string): string => `Cannot read lexicon at ${file}: permission denied (EACCES)`;

  it('names the chmod for a permission error, and LEXICON_PATH only for the global file', () => {
    expect(unreadableLexiconFix(denied('/home/me/.config/lexicon/lexicon.yaml'))).toBe(
      'make that file readable by you (chmod u+rw /home/me/.config/lexicon/lexicon.yaml), or point LEXICON_PATH at a file you own',
    );
    expect(unreadableLexiconFix(denied('/repo/my app/.lexicon.yaml'))).toBe("make that file readable by you (chmod u+rw '/repo/my app/.lexicon.yaml')");
    // A path the terminal would show differently is not put in a command.
    expect(unreadableLexiconFix(denied('/tmp/a\u001b[31m/lexicon.yaml'))).toContain('(chmod u+rw <file>)');
  });

  it('gives the export line when LEXICON_PATH sits under a file', () => {
    const message = 'Cannot read lexicon at /home/me/notes.txt/lexicon.yaml: /home/me/notes.txt is not a directory, so no lexicon file can be there';
    expect(unreadableLexiconFix(message)).toBe('point LEXICON_PATH at a file in an existing directory (export LEXICON_PATH=~/.config/lexicon/lexicon.yaml), or unset it');
    expect(unreadableLexiconFix('Invalid lexicon at /x/lexicon.yaml: terms: nope')).toBeUndefined();
  });

  it('reaches the CLI and an MCP client as the same fix', () => {
    const message = denied('/home/me/.config/lexicon/lexicon.yaml');
    const fix = unreadableLexiconFix(message);
    expect(io.unreadableLexiconHint(message)).toBe(`the command stopped and nothing was changed; ${fix}, then check it with: lexicon doctor`);
    expect(withLexiconFix(message)).toBe(
      `${message}\nNothing was read or changed. Ask the user to ${fix} (LEXICON_PATH is read from this server's environment), then check it with lexicon_doctor.`,
    );
  });
});
