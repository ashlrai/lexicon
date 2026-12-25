/**
 * What `lexicon serve --install`, `--uninstall` and `--pair` promise on the
 * paths a user reaches when something is off: an OS with no login service, a
 * health check that answers with an error, a desktop with no known browser
 * opener, a launchd too old for `bootout`, and an environment that cannot be
 * carried into a Scheduled Task. Each says what happened and what to do, in
 * text and under --json, and runs no service command it should not.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ExecResult, ServeExec } from '../src/cli/cmd-serve.js';
import { runServe, SERVE_ENV_FILE_NAME } from '../src/cli/cmd-serve.js';
import type { IO } from '../src/cli/commands.js';
import { launchAgentPath } from '../src/cli/serve-paths.js';
import { ensureServeConfig, getServePath } from '../src/serve/index.js';

let home: string;
let globalPath: string;
let cliPath: string;

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-serve-contract-')));
  globalPath = path.join(home, 'config', 'lexicon.yaml');
  await fs.mkdir(path.dirname(globalPath), { recursive: true });
  await fs.writeFile(globalPath, 'version: 1\nterms: []\n');
  cliPath = path.join(home, 'opt', 'lexicon', 'dist', 'cli', 'index.js');
  await fs.mkdir(path.dirname(cliPath), { recursive: true });
  await fs.writeFile(cliPath, '#!/usr/bin/env node\n');
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function memIO(): IO & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (s) => out.push(s), stderr: (s) => err.push(s) };
}

/** Records every command; `fails` names the `cmd sub` pairs that exit 1. */
function recordingExec(calls: string[][], fails: readonly string[] = []): ServeExec {
  return async (cmd, args): Promise<ExecResult> => {
    calls.push([cmd, ...args]);
    return fails.includes(`${cmd} ${args[0]}`) ? { code: 1, stdout: '', stderr: `${cmd} ${args[0]} failed` } : { code: 0, stdout: '', stderr: '' };
  };
}

const respond = (status: number, body: unknown): typeof fetch => (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch;

describe('lexicon serve --install on an OS with no login service', () => {
  it('runs no service command, names the platform and points at the foreground server', async () => {
    const calls: string[][] = [];
    const io = memIO();
    const code = await runServe({ install: true, globalPath }, io, { platform: 'freebsd', home, env: {}, cliPath, exec: recordingExec(calls) });
    expect(code).toBe(1);
    expect(calls).toEqual([]);
    expect(io.err.join('')).toContain('serve --install is not supported on freebsd; run `lexicon serve` from your session startup instead');
    expect(io.out.join('')).not.toContain('installed');
  });

  it('--json reports the same refusal as one document with a next step', async () => {
    const io = memIO();
    const code = await runServe({ install: true, json: true, globalPath }, io, { platform: 'freebsd', home, env: {}, cliPath, exec: recordingExec([]) });
    expect(code).toBe(1);
    expect(JSON.parse(io.out.join(''))).toEqual({
      ok: false,
      action: 'install',
      platform: 'freebsd',
      output: '',
      error: 'serve --install is not supported on freebsd; run `lexicon serve` from your session startup instead',
      nextStep: 'start the local API in the foreground with: lexicon serve',
    });
  });
});

describe('lexicon serve --pair when the server cannot be paired with', () => {
  beforeEach(async () => {
    await ensureServeConfig({ globalPath });
  });

  it('treats an error answer from /health as down, says which status, and opens no browser', async () => {
    const calls: string[][] = [];
    const io = memIO();
    const deps = { platform: 'darwin' as const, home, fetch: respond(503, { ok: false }), exec: recordingExec(calls) };
    expect(await runServe({ pair: true, globalPath }, io, deps)).toBe(1);
    expect(calls).toEqual([]);
    expect(io.err.join('')).toContain('lexicon serve is down at http://127.0.0.1:41733 (HTTP 503)');
    expect(io.err.join('')).toContain('lexicon serve --install');

    const json = memIO();
    expect(await runServe({ pair: true, json: true, globalPath }, json, deps)).toBe(1);
    expect(JSON.parse(json.out.join(''))).toMatchObject({ ok: false, up: false, reason: 'HTTP 503', url: 'http://127.0.0.1:41733/pair' });
    expect(calls).toEqual([]);
  });

  it('on a platform with no known browser opener, prints the URL to open by hand and exits 1', async () => {
    const calls: string[][] = [];
    const io = memIO();
    const deps = { platform: 'aix' as const, home, fetch: respond(200, { ok: true, version: '1.0.0', terms: 0 }), exec: recordingExec(calls) };
    expect(await runServe({ pair: true, globalPath }, io, deps)).toBe(1);
    expect(calls).toEqual([]);
    expect(io.err.join('')).toContain('could not open a browser (no browser opener known for aix)');
    expect(io.out.join('')).toContain('open this URL in the browser that has the Lexicon extension: http://127.0.0.1:41733/pair');

    const json = memIO();
    expect(await runServe({ pair: true, json: true, globalPath }, json, deps)).toBe(1);
    expect(JSON.parse(json.out.join(''))).toMatchObject({ ok: false, up: true, opened: false, url: 'http://127.0.0.1:41733/pair', error: 'no browser opener known for aix', nextStep: 'open this URL in the browser that has the Lexicon extension' });
  });
});

describe('lexicon serve --uninstall on macOS', () => {
  it('falls back to launchctl unload when bootout fails, and still removes the plist', async () => {
    const plistPath = launchAgentPath(home, {});
    await fs.mkdir(path.dirname(plistPath), { recursive: true });
    await fs.writeFile(plistPath, '<plist/>');
    const calls: string[][] = [];
    const io = memIO();
    const code = await runServe({ uninstall: true, globalPath }, io, { platform: 'darwin', home, env: {}, uid: 501, exec: recordingExec(calls, ['launchctl bootout']) });
    expect(code).toBe(0);
    expect(calls).toEqual([
      ['launchctl', 'bootout', 'gui/501/ai.ashlr.lexicon.serve'],
      ['launchctl', 'unload', plistPath],
    ]);
    await expect(fs.access(plistPath)).rejects.toThrow();
    expect(io.out.join('')).toContain(`removed ${plistPath}`);
  });

  it('does not run unload when bootout worked', async () => {
    const calls: string[][] = [];
    expect(await runServe({ uninstall: true, globalPath }, memIO(), { platform: 'darwin', home, env: {}, uid: 501, exec: recordingExec(calls) })).toBe(0);
    expect(calls.map((c) => c[1])).toEqual(['bootout']);
  });
});

describe('lexicon serve --install on Windows with an environment an env file cannot hold', () => {
  it('refuses before creating the task, writes no serve.env, and says how to proceed', async () => {
    const calls: string[][] = [];
    const io = memIO();
    const env = { LEXICON_PATH: path.join(home, 'config', 'my\nlexicon.yaml') };
    const deps = { platform: 'win32' as const, home, env, cliPath, nodePath: 'C:\\node\\node.exe', nodeVersion: 'v22.9.0', exec: recordingExec(calls) };
    expect(await runServe({ install: true, globalPath }, io, deps)).toBe(1);
    expect(calls).toEqual([]);
    expect(io.err.join('')).toContain('cannot carry the environment into the Scheduled Task: LEXICON_PATH contains a line break; nothing is installed');
    await expect(fs.access(path.join(path.dirname(getServePath({ globalPath })), SERVE_ENV_FILE_NAME))).rejects.toThrow();

    const json = memIO();
    expect(await runServe({ install: true, json: true, globalPath }, json, deps)).toBe(1);
    const doc = JSON.parse(json.out.join('')) as { ok: boolean; error: string; nextStep: string };
    expect(doc.ok).toBe(false);
    expect(doc.error).toContain('LEXICON_PATH contains a line break');
    expect(doc.nextStep).toContain('lexicon serve --install');
    expect(calls).toEqual([]);
  });
});

describe('a service command that never ran', () => {
  it('says it could not run the program and how to fix it, not "exit error"', async () => {
    const io = memIO();
    const exec: ServeExec = async () => ({ code: null, stdout: '', stderr: 'spawn launchctl ENOENT' });
    await runServe({ install: true, globalPath }, io, { platform: 'darwin', home, env: {}, cliPath, exec });
    const err = io.err.join('');
    expect(err).toContain('could not run launchctl: spawn launchctl ENOENT; check that it is installed and on PATH, then run the command again');
    expect(err).not.toContain('exit error');
  });

  it('does not blame PATH when the system refused to start it', async () => {
    const io = memIO();
    const exec: ServeExec = async () => ({ code: null, stdout: '', stderr: 'spawn EPERM' });
    await runServe({ install: true, globalPath }, io, { platform: 'darwin', home, env: {}, cliPath, exec });
    const err = io.err.join('');
    expect(err).toContain(
      'could not run launchctl: spawn EPERM; the system refused to start it (a sandbox or restricted shell blocks launchctl): run the command again from a normal terminal session',
    );
    expect(err).not.toContain('on PATH');
  });
});
