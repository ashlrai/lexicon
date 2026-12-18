/**
 * The resident expander's `cli-read` op (src/daemon/expander-server.ts): a
 * client sends {"op":"cli-read","argv":[...],"context":...} over the socket
 * and the daemon runs the command in-process, answering {stdout, stderr,
 * code}. The socket is reachable by any process of this user, so the op
 * re-runs the client's own gates instead of trusting the argv: the context
 * must equal the daemon's own environment snapshot (cliReadContext) and the
 * argv must name a read-only command (isFastRead), or the whole request is
 * refused with 'CLI read context or command not supported'.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildIndex } from '../../src/core/index.js';
import type { LoadedLexicon, Lexicon } from '../../src/core/types.js';
import { createExpanderSession } from '../../src/daemon/expander-server.js';
import { cliReadContext } from '../../src/daemon/fast-client.js';

const lexicon: Lexicon = { version: 1, terms: [{ canonical: 'Ashlr.AI', aliases: ['Ashler'], category: 'brand' }] };
const loaded = (): LoadedLexicon => ({
  merged: lexicon,
  global: { path: process.env.LEXICON_PATH ?? '', scope: 'global', lexicon, exists: true },
});

let dir: string;
let home: string;
let savedEnv: Record<string, string | undefined>;

const ENV_KEYS = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'LEXICON_PATH', 'LEXICON_DEBUG'];

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'lxd-'));
  home = mkdtempSync(path.join(os.tmpdir(), 'lxh-'));
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, '.config');
  process.env.LEXICON_PATH = path.join(home, 'lexicon.yaml');
  delete process.env.LEXICON_DEBUG;
  writeFileSync(process.env.LEXICON_PATH, 'version: 1\nterms:\n  - canonical: "Ashlr.AI"\n    aliases: ["Ashler"]\n    category: brand\n');
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** A session handler with the ctx cli-read never touches (it runs the real CLI path). */
function session() {
  return createExpanderSession({
    lexicon: { get: async () => ({ loaded: loaded(), index: buildIndex(lexicon), generation: 1 }) },
    expanderOptions: {},
    version: '9.9.9',
    clipboard: async () => ({ changed: false, written: false, corrections: 0, pasted: false }),
  });
}

const ask = (argv: unknown, context: unknown = cliReadContext()) => session()({ op: 'cli-read', argv, context });

describe('cli-read: the in-process read commands', () => {
  it('runs `list` and returns its captured output', async () => {
    const res = await ask(['list', '--cwd', dir]);
    expect(res).toMatchObject({ stderr: '', code: 0 });
    expect(res.stdout).toContain('Ashlr.AI');
    expect(res.stdout).toContain('Ashler');
    expect(res.stdout).toContain(`global: ${process.env.LEXICON_PATH}`);
    expect(res.stdout).toContain('project: (none)');
  });

  it('accepts the `ls` alias and the --json document', async () => {
    const res = await ask(['ls', '--cwd', dir, '--json']);
    expect(res).toMatchObject({ code: 0 });
    const terms = JSON.parse(res.stdout as string) as { canonical: string }[];
    expect(terms.map((t) => t.canonical)).toEqual(['Ashlr.AI']);
  });

  it('answers `stats`, `path` and `export` from the same lexicon', async () => {
    const stats = await ask(['stats', '--cwd', dir]);
    expect(stats).toMatchObject({ code: 0 });
    expect(stats.stdout).not.toBe('');

    const pathRes = await ask(['path', '--cwd', dir]);
    expect(pathRes).toMatchObject({ code: 0 });
    expect(pathRes.stdout).toContain(process.env.LEXICON_PATH);

    const formats = await ask(['export', '--cwd', dir]);
    expect(formats).toMatchObject({ code: 0 });
    expect(formats.stdout).toContain('available formats:');
  });

  it('exports a format to stdout, never to a file', async () => {
    const res = await ask(['export', 'json', '--cwd', dir]);
    expect(res).toMatchObject({ stderr: '', code: 0 });
    expect(res.stdout).toContain('Ashlr.AI');
  });
});

describe('cli-read: the refusal battery', () => {
  const REFUSAL = 'CLI read context or command not supported';

  it('refuses a missing or stale context', async () => {
    await expect(session()({ op: 'cli-read', argv: ['list'] })).rejects.toThrow(REFUSAL);
    // A context captured in another cwd or with other env no longer matches.
    await expect(ask(['list'], 'stale-context')).rejects.toThrow(REFUSAL);
  });

  it.each([
    ['write commands', ['add', 'X', 'Y']],
    ['remove', ['remove', 'X']],
    ['trust', ['trust']],
    ['normalize (has stdin and writes hits)', ['normalize', 'x']],
    ['doctor', ['doctor']],
    ['a misspelled command', ['lst']],
  ])('refuses %s', async (_name, argv) => {
    await expect(ask(argv)).rejects.toThrow(REFUSAL);
  });

  it.each([
    ['--help', ['list', '--help']],
    ['-h', ['list', '-h']],
    ['--version', ['list', '--version']],
    ['-V', ['list', '-V']],
    ['--debug', ['list', '--debug']],
    ['--out as two words', ['export', 'json', '--out', 'file.json']],
    ['--out= joined', ['export', 'json', '--out=file.json']],
  ])('refuses a fast-read argv carrying %s', async (_name, argv) => {
    await expect(ask(argv)).rejects.toThrow(REFUSAL);
  });

  it('refuses a malformed argv', async () => {
    await expect(ask('list')).rejects.toThrow(REFUSAL);
    await expect(ask([42])).rejects.toThrow(REFUSAL);
    await expect(ask(['list', 42])).rejects.toThrow(REFUSAL);
    await expect(ask([])).rejects.toThrow(REFUSAL);
  });

  it('refuses while LEXICON_DEBUG=1: the direct CLI owns debug output', async () => {
    process.env.LEXICON_DEBUG = '1';
    await expect(ask(['list', '--cwd', dir])).rejects.toThrow(REFUSAL);
  });
});

describe('cli-read: errors inside the command', () => {
  it('a usage error surfaces as a failure, not a captured result', async () => {
    // The client falls back to running the command itself on ok:false.
    await expect(ask(['list', '--bogus', '--cwd', dir])).rejects.toThrow(/unknown option/);
  });

  it('a --cwd that is not a directory is refused by the command, like the direct CLI', async () => {
    await expect(ask(['list', '--cwd', path.join(dir, 'missing')])).rejects.toThrow(/not an accessible directory/);
  });
});
