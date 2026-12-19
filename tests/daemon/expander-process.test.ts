/**
 * The resident expander as a real process (issue #220): `lexicon daemon
 * --expander` is spawned through the CLI entry, against a real lexicon YAML in
 * a throwaway HOME, and driven over its socket. tests/daemon/expander-server.test.ts
 * covers the protocol in-process with an injected loader and an AbortSignal;
 * this file covers what only a process shows: the signals that stop it and
 * their exit status, the socket file across a clean stop, a refused second
 * start and a SIGKILL, live reloads of the real file (a broken edit included),
 * clients that hang up mid-request, and the CLI fast-read answer matching the
 * direct CLI.
 *
 * Every daemon listens on an explicit `--socket` in the test's own directory,
 * never the default address (see MACHINE_WIDE_FILES in vitest.config.ts), and
 * every child gets HOME, the XDG directories and LEXICON_PATH in that
 * directory. POSIX only: Windows has no SIGTERM handler to exercise and no
 * socket file. Like tests/e2e.test.ts, the children run the TypeScript through
 * tsx, or dist/ under plain node with LEXICON_E2E_DIST=1, and
 * LEXICON_SKIP_E2E=1 skips the file.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FROM_DIST = process.env.LEXICON_E2E_DIST === '1';
const entry = (dir: string, name: string): string =>
  FROM_DIST ? path.join(REPO_ROOT, 'dist', dir, `${name}.js`) : path.join(REPO_ROOT, 'src', dir, `${name}.ts`);
const CLI = entry('cli', 'index');
/** The CLI without the fast-read probe, for the direct answer to compare with. */
const CLI_DIRECT = entry('cli', 'run');
const FAST_CLIENT = entry('daemon', 'fast-client');
// By absolute URL: the children run in the test directory, where a bare `tsx` does not resolve.
const TSX = pathToFileURL(createRequire(path.join(REPO_ROOT, 'package.json')).resolve('tsx')).href;
const loader = (script: string): string[] => (/\.[cm]?js$/.test(script) ? [] : ['--import', TSX]);
const nodeArgs = (script: string): string[] => [...loader(script), script];
const VERSION = (JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }).version;
const LISTENING = 'lexicon expander listening on';
const SPAWN_TIMEOUT_MS = 20_000;

const ASHLR = 'version: 1\nterms:\n  - canonical: "Ashlr.AI"\n    aliases: ["Ashler"]\n';
const WITH_LOCUS = `${ASHLR}  - canonical: "Locus"\n    aliases: ["Lokus"]\n`;
const WITH_WEYV = `${WITH_LOCUS}  - canonical: "Weyv"\n    aliases: ["Wave Ashlr"]\n`;
const BROKEN = 'version: 1\nterms: [\n  - canonical: "Ashlr.AI"\n';

let dir: string;
let sock: string;
let env: NodeJS.ProcessEnv;
let children: ChildProcessWithoutNullStreams[];
let sockets: net.Socket[];

beforeEach(() => {
  // Short: a Unix socket path is limited to 103 bytes on macOS.
  dir = mkdtempSync(path.join(os.tmpdir(), 'lxp-'));
  sock = path.join(dir, 's', 'x.sock');
  env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    XDG_CONFIG_HOME: path.join(dir, 'config'),
    XDG_STATE_HOME: path.join(dir, 'state'),
    XDG_RUNTIME_DIR: path.join(dir, 'runtime'),
    LEXICON_PATH: path.join(dir, 'lexicon.yaml'),
    NO_COLOR: '1',
  };
  for (const key of ['LEXICON_TRUST_ALL', 'LEXICON_DEBUG', 'NODE_OPTIONS']) delete env[key];
  writeFileSync(env.LEXICON_PATH!, ASHLR);
  children = [];
  sockets = [];
});

afterEach(async () => {
  for (const s of sockets) s.destroy();
  await Promise.all(children.map((child) => (child.exitCode === null && child.signalCode === null ? stopChild(child, 'SIGKILL') : undefined)));
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface Daemon {
  child: ChildProcessWithoutNullStreams;
  stdout: () => string;
  stderr: () => string;
  exited: Promise<Exit>;
}

/** Spawns `lexicon daemon --expander --socket <sock> ...` in the test directory. */
function spawnDaemon(extra: string[] = []): Daemon {
  const child = spawn(process.execPath, [...nodeArgs(CLI), 'daemon', '--expander', '--socket', sock, ...extra], {
    cwd: dir,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
  child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
  const exited = new Promise<Exit>((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  return { child, stdout: () => stdout, stderr: () => stderr, exited };
}

/** Waits until `check` is true, or fails with `what` after `ms`. */
async function until(check: () => boolean, what: string, ms = SPAWN_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Spawns the expander and waits for its listening line; fails with its stderr if it exits first. */
async function startDaemon(): Promise<Daemon> {
  const d = spawnDaemon();
  let exit: Exit | undefined;
  void d.exited.then((e) => (exit = e));
  await until(() => d.stdout().includes(LISTENING) || exit !== undefined, 'the expander to listen');
  if (!d.stdout().includes(LISTENING)) {
    throw new Error(`expander exited (${exit?.code ?? exit?.signal}) before listening: ${d.stderr()}`);
  }
  return d;
}

async function stopChild(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): Promise<Exit> {
  const exited = new Promise<Exit>((resolve) => child.once('exit', (code, sig) => resolve({ code, signal: sig })));
  child.kill(signal);
  return exited;
}

interface Client {
  ask: (req: unknown) => Promise<Record<string, unknown>>;
  socket: net.Socket;
}

/** A connection that sends JSON lines and resolves each answer line in order. */
async function connect(socketPath = sock): Promise<Client> {
  const socket = net.connect(socketPath);
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  socket.setEncoding('utf8');
  let buffered = '';
  const waiting: ((v: Record<string, unknown>) => void)[] = [];
  socket.on('data', (d: string) => {
    buffered += d;
    let nl: number;
    while ((nl = buffered.indexOf('\n')) !== -1) {
      const line = buffered.slice(0, nl);
      buffered = buffered.slice(nl + 1);
      waiting.shift()?.(JSON.parse(line) as Record<string, unknown>);
    }
  });
  const ask = (req: unknown): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      waiting.push(resolve);
      socket.write(`${JSON.stringify(req)}\n`);
    });
  return { ask, socket };
}

/** One request on a fresh connection. */
async function askOnce(req: unknown): Promise<Record<string, unknown>> {
  const c = await connect();
  try {
    return await c.ask(req);
  } finally {
    c.socket.destroy();
  }
}

/** The error a connect to `socketPath` fails with, or undefined if it connects. */
function connectError(socketPath = sock): Promise<NodeJS.ErrnoException | undefined> {
  return new Promise((resolve) => {
    const probe = net.connect(socketPath);
    probe.once('connect', () => {
      probe.destroy();
      resolve(undefined);
    });
    probe.once('error', (e: NodeJS.ErrnoException) => resolve(e));
  });
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs node with `args` in the test directory and environment, collecting everything. */
function runNode(args: string[]): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`node ${args.join(' ')} timed out; stderr: ${stderr}`));
    }, SPAWN_TIMEOUT_MS);
    child.once('error', reject);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * `tryFastRead(argv)` against `sock`, from a separate process in the same
 * directory and environment as the daemon, so the opaque CLI context (cwd,
 * home, overrides, stdout not a TTY) matches as it does for a real CLI run.
 */
async function fastRead(argv: string[]): Promise<{ stdout: string; stderr: string; code: number } | null> {
  const script = [
    `const { tryFastRead } = await import(${JSON.stringify(pathToFileURL(FAST_CLIENT).href)});`,
    `const result = await tryFastRead(${JSON.stringify(argv)}, ${JSON.stringify(sock)}, 10000);`,
    'process.stderr.write(JSON.stringify(result ?? null));',
  ].join('\n');
  const run = await runNode([...loader(FAST_CLIENT), '--input-type=module', '-e', script]);
  expect(run.code, run.stderr).toBe(0);
  return JSON.parse(run.stderr) as { stdout: string; stderr: string; code: number } | null;
}

describe.skipIf(process.platform === 'win32' || process.env.LEXICON_SKIP_E2E)('resident expander process (issue #220)', () => {
  it.each([
    ['SIGTERM', 143],
    ['SIGINT', 130],
  ] as const)('serves the real lexicon file, exits %s as %i and removes its socket', async (signal, status) => {
    const d = await startDaemon();
    expect(d.stdout()).toBe(`${LISTENING} ${sock} (1 terms); ctrl-C to stop\n`);
    expect(statSync(sock).isSocket()).toBe(true);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(sock)).mode & 0o777).toBe(0o700);

    expect(await askOnce({ id: 1, op: 'ping' })).toEqual({ id: 1, ok: true, version: VERSION, terms: 1 });
    expect(await askOnce({ op: 'normalize', text: 'tell Ashler to ship it' })).toMatchObject({
      ok: true,
      output: 'tell Ashlr.AI to ship it',
      changed: true,
    });

    expect(await stopChild(d.child, signal)).toEqual({ code: status, signal: null });
    expect(existsSync(sock)).toBe(false);
    expect(d.stderr()).toBe('');
  });

  it('refuses a second expander on a live socket and leaves the first one serving', async () => {
    const first = await startDaemon();
    const second = spawnDaemon();
    const exit = await second.exited;
    expect(exit.code).not.toBe(0);
    expect(exit.code).not.toBeNull();
    expect(second.stdout()).not.toContain(LISTENING);
    expect(second.stderr()).toMatch(/an expander is already listening on/);
    expect(second.stderr()).toContain('--socket');

    // The refusal removed nothing: the first daemon still owns the socket.
    expect(statSync(sock).isSocket()).toBe(true);
    expect(await askOnce({ op: 'ping' })).toMatchObject({ ok: true, terms: 1 });
    expect(await stopChild(first.child, 'SIGTERM')).toEqual({ code: 143, signal: null });
  });

  it('replaces the stale socket a SIGKILLed expander leaves behind', async () => {
    const killed = await startDaemon();
    expect(await stopChild(killed.child, 'SIGKILL')).toEqual({ code: null, signal: 'SIGKILL' });
    // No handler ran, so the socket file is still there and nothing answers it.
    expect(statSync(sock).isSocket()).toBe(true);
    expect((await connectError())?.code).toBe('ECONNREFUSED');

    const restarted = await startDaemon();
    expect(restarted.stderr()).toBe('');
    expect(await askOnce({ op: 'ping' })).toMatchObject({ ok: true, version: VERSION, terms: 1 });
    expect(await stopChild(restarted.child, 'SIGTERM')).toEqual({ code: 143, signal: null });
    expect(existsSync(sock)).toBe(false);
  });

  it('picks up edits to the lexicon file, keeps serving through a broken edit, and recovers', async () => {
    const d = await startDaemon();
    const c = await connect();
    expect(await c.ask({ op: 'normalize', text: 'ship Lokus' })).toMatchObject({ ok: true, changed: false });

    writeFileSync(env.LEXICON_PATH!, WITH_LOCUS);
    expect(await c.ask({ op: 'normalize', text: 'ship Lokus' })).toMatchObject({ ok: true, output: 'ship Locus', changed: true });
    // The open connection's expander picks the new index up at its next word boundary.
    expect((await c.ask({ op: 'type', text: 'Lokus ' })).action).toMatchObject({ kind: 'expand', insert: 'Locus ' });
    expect(await c.ask({ op: 'ping' })).toMatchObject({ terms: 2 });

    // A half-saved file: the previous lexicon keeps serving and the failure is reported once.
    writeFileSync(env.LEXICON_PATH!, BROKEN);
    const secret = 'hunter2';
    for (const ch of `${secret} `) await c.ask({ op: 'type', text: ch });
    expect(await c.ask({ op: 'normalize', text: 'ship Lokus' })).toMatchObject({ ok: true, output: 'ship Locus' });
    expect(await c.ask({ op: 'ping' })).toMatchObject({ ok: true, terms: 2 });
    await until(() => d.stderr().includes('expander: lexicon reload failed, using previous:'), 'the reload failure on stderr', 5_000);
    expect(d.stderr().match(/reload failed/g)).toHaveLength(1);

    writeFileSync(env.LEXICON_PATH!, WITH_WEYV);
    expect(await c.ask({ op: 'normalize', text: 'on Wave Ashlr' })).toMatchObject({ ok: true, output: 'on Weyv', changed: true });
    expect(await c.ask({ op: 'ping' })).toMatchObject({ terms: 3 });

    c.socket.destroy();
    expect(await stopChild(d.child, 'SIGTERM')).toEqual({ code: 143, signal: null });
    // Typed text never reaches the daemon's streams, even beside a reload error.
    expect(`${d.stdout()}\n${d.stderr()}`).not.toContain(secret);
    expect(d.stderr().match(/reload failed/g)).toHaveLength(1);
  });

  it('exits before listening when the lexicon file will not load, leaving no socket', async () => {
    writeFileSync(env.LEXICON_PATH!, BROKEN);
    const d = spawnDaemon();
    const exit = await d.exited;
    expect(exit.signal).toBeNull();
    expect(exit.code).not.toBe(0);
    expect(d.stdout()).not.toContain(LISTENING);
    expect(d.stderr()).not.toBe('');
    expect(existsSync(sock)).toBe(false);
  });

  it('outlives clients that hang up mid-request', async () => {
    const d = await startDaemon();

    // Half a request line, then gone.
    const half = await connect();
    half.socket.write('{"op":"ping"');
    half.socket.destroy();

    // A full request, gone before the answer is written.
    const early = await connect();
    early.socket.write(`${JSON.stringify({ op: 'normalize', text: 'tell Ashler '.repeat(500) })}\n`);
    early.socket.destroy();

    // An oversized line, gone while it is still being sent.
    const huge = await connect();
    huge.socket.write('x'.repeat(200_000));
    huge.socket.destroy();

    // Many connections opened and dropped at once.
    await Promise.all(Array.from({ length: 20 }, async () => (await connect()).socket.destroy()));

    expect(await askOnce({ id: 'after', op: 'ping' })).toEqual({ id: 'after', ok: true, version: VERSION, terms: 1 });
    expect(d.child.exitCode).toBeNull();
    expect(await stopChild(d.child, 'SIGTERM')).toEqual({ code: 143, signal: null });
    expect(d.stderr()).toBe('');
  });

  it('answers a CLI fast read with the direct CLI output, from fresh files', async () => {
    const d = await startDaemon();
    const direct = await runNode([...nodeArgs(CLI_DIRECT), 'list', '--json']);
    expect(direct.code, direct.stderr).toBe(0);
    expect(direct.stdout).toContain('Ashlr.AI');

    const fast = await fastRead(['list', '--json']);
    expect(fast).toEqual({ stdout: direct.stdout, stderr: direct.stderr, code: 0 });

    // cli-read loads the files for every request, so a new term shows at once.
    writeFileSync(env.LEXICON_PATH!, WITH_LOCUS);
    const after = await fastRead(['list', '--json']);
    expect(after?.code).toBe(0);
    expect(after?.stdout).toContain('Locus');

    // A mutation is never answered by the daemon: the caller falls back.
    expect(await fastRead(['add', 'Phantom', '--alias', 'Fantom'])).toBeNull();

    expect(await stopChild(d.child, 'SIGTERM')).toEqual({ code: 143, signal: null });
  });
});
