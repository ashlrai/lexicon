/**
 * `lexicon trust` / `untrust` edges a user meets: a directory as the target,
 * a long preview, --dry-run (which must pin nothing), listing with an empty
 * registry or LEXICON_TRUST_ALL, and untrusting when the registry is broken.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runTrust, runUntrust } from '../src/cli/cmd-trust.js';
import { TRUST_ALL_ENV, getTrustPath, listTrusted, trustProject } from '../src/core/trust.js';
import { PromptClosedError } from '../src/cli/prompt.js';
import type { Prompter } from '../src/cli/prompt.js';
import { makeIO, scripted } from './helpers.js';

let tmp: string;
let repo: string;
let projectPath: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ['LEXICON_PATH', 'XDG_CONFIG_HOME', TRUST_ALL_ENV];

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-trust-edges-')));
  repo = path.join(tmp, 'repo');
  projectPath = path.join(repo, '.lexicon.yaml');
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(projectPath, 'version: 1\nterms:\n  - canonical: Ashlr.AI\n    aliases: [Ashler]\n');
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  // The registry lives next to the global lexicon, so the user's real one is never touched.
  process.env.LEXICON_PATH = path.join(tmp, 'config', 'lexicon.yaml');
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const globalPath = (): string => path.join(tmp, 'config', 'lexicon.yaml');

describe('lexicon trust target', () => {
  it('treats a directory as the .lexicon.yaml inside it', async () => {
    const io = makeIO();
    expect(await runTrust(repo, { yes: true }, io)).toBe(0);
    expect((await listTrusted({ globalPath: globalPath() })).map((e) => e.path)).toEqual([projectPath]);
  });

  it('shows at most 25 terms and says how many more there are', async () => {
    const terms = Array.from({ length: 30 }, (_, i) => `  - canonical: Term${i}\n    aliases: [alias${i}]\n`).join('');
    await fs.writeFile(projectPath, `version: 1\nterms:\n${terms}`);
    const io = makeIO();
    expect(await runTrust(projectPath, { yes: true }, io)).toBe(0);
    expect(io.out).toContain('Term24');
    expect(io.out).not.toContain('Term25');
    expect(io.out).toContain('... and 5 more');
  });
});

describe('lexicon trust --dry-run', () => {
  it('reports the pin a real run would write and writes nothing', async () => {
    const io = makeIO();
    expect(await runTrust(projectPath, { dryRun: true, yes: true }, io)).toBe(0);
    expect(io.out).toContain('nothing was pinned');
    expect(io.out).toContain('lexicon trust --yes');
    expect(await listTrusted({ globalPath: globalPath() })).toEqual([]);
  });

  it('says "updated" in JSON when the file changed since it was trusted, still without pinning', async () => {
    await trustProject(projectPath, { globalPath: globalPath() });
    const [before] = await listTrusted({ globalPath: globalPath() });
    await fs.appendFile(projectPath, '  - canonical: Lexicon\n    aliases: [lexican]\n');
    const io = makeIO();
    expect(await runTrust(projectPath, { dryRun: true, json: true }, io)).toBe(0);
    expect(JSON.parse(io.out)).toMatchObject({ ok: true, dryRun: true, previousStatus: 'changed', result: 'updated', status: 'trusted' });
    expect((await listTrusted({ globalPath: globalPath() }))[0]?.sha256).toBe(before?.sha256);
  });
});

describe('lexicon trust --list', () => {
  it('says so when nothing is trusted', async () => {
    const io = makeIO();
    expect(await runTrust(undefined, { cwd: repo, list: true }, io)).toBe(0);
    expect(io.out).toContain('no trusted project lexicons (run: lexicon trust)');
    expect(io.out).not.toContain('LEXICON_TRUST_ALL');
  });

  it('warns that LEXICON_TRUST_ALL trusts every project, in text and JSON', async () => {
    process.env[TRUST_ALL_ENV] = '1';
    const text = makeIO();
    expect(await runTrust(undefined, { cwd: repo, list: true }, text)).toBe(0);
    expect(text.out).toContain('LEXICON_TRUST_ALL is set: every project lexicon is treated as trusted');
    const json = makeIO();
    expect(await runTrust(undefined, { cwd: repo, list: true, json: true }, json)).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, trustAll: true, trusted: [] });
  });
});

describe('lexicon untrust', () => {
  it('refuses, naming the registry, when the registry is not valid JSON', async () => {
    const registry = getTrustPath({ globalPath: globalPath() });
    await fs.mkdir(path.dirname(registry), { recursive: true });
    await fs.writeFile(registry, '{ "version": 1, "trusted": {');
    const io = makeIO();
    expect(await runUntrust(projectPath, {}, io)).toBe(1);
    expect(io.err).toContain(registry);
    expect(await fs.readFile(registry, 'utf8')).toBe('{ "version": 1, "trusted": {');
  });

  it('--dry-run reports the removal and keeps the entry', async () => {
    await trustProject(projectPath, { globalPath: globalPath() });
    const io = makeIO();
    expect(await runUntrust(projectPath, { dryRun: true }, io)).toBe(0);
    expect(io.out).toContain('would untrust');
    expect(await listTrusted({ globalPath: globalPath() })).toHaveLength(1);
  });
});

// The path a person at a terminal takes: preview, one question, and only a
// yes pins the bytes that were shown. Under --json the preview and the
// question go to stderr so stdout stays one document.
describe('lexicon trust at a terminal', () => {
  const tty = (prompter: Prompter) => ({ isInteractive: () => true, createPrompter: () => prompter });
  const trusted = async () => (await listTrusted({ globalPath: globalPath() })).map((e) => e.path);

  it('previews the file, asks once with no as the default, and pins on yes', async () => {
    const p = scripted(['y']);
    const io = makeIO();
    expect(await runTrust(projectPath, {}, io, tty(p))).toBe(0);
    expect(p.asked).toHaveLength(1);
    expect(p.asked[0]).toContain(projectPath);
    expect(p.defaults).toEqual([false]);
    expect(io.out.indexOf('Ashlr.AI')).toBeLessThan(io.out.indexOf(`trusted ${projectPath}`));
    expect(await trusted()).toEqual([projectPath]);
  });

  it.each([
    ['an explicit no', 'n'],
    ['Enter (the default)', ''],
  ])('pins nothing and exits 0 on %s', async (_label, answer) => {
    const io = makeIO();
    expect(await runTrust(projectPath, {}, io, tty(scripted([answer])))).toBe(0);
    expect(io.out).toContain('declined; nothing was trusted.');
    expect(await trusted()).toEqual([]);
  });

  it('treats closed input (EOF, ctrl-D) as a no', async () => {
    const closed: Prompter = { ...scripted([]), confirm: async () => { throw new PromptClosedError(); } };
    const io = makeIO();
    expect(await runTrust(projectPath, {}, io, tty(closed))).toBe(0);
    expect(io.out).toContain('declined; nothing was trusted.');
    expect(await trusted()).toEqual([]);
  });

  it('keeps stdout one JSON document: preview on stderr, a declined result on stdout', async () => {
    const io = makeIO();
    expect(await runTrust(projectPath, { json: true }, io, tty(scripted(['n'])))).toBe(0);
    expect(io.err).toContain('Ashlr.AI');
    expect(JSON.parse(io.out)).toMatchObject({ ok: true, action: 'trust', result: 'declined', status: 'untrusted' });
    expect(await trusted()).toEqual([]);
  });

  it('refuses a file edited while the question was open, even after a yes', async () => {
    const p = scripted(['y']);
    const editing: Prompter = {
      ...p,
      confirm: async (q, def) => {
        await fs.appendFile(projectPath, '  - canonical: Sneaky\n    aliases: [the]\n');
        return p.confirm(q, def);
      },
    };
    const io = makeIO();
    expect(await runTrust(projectPath, {}, io, tty(editing))).toBe(1);
    expect(io.err).toContain('changed while waiting for confirmation; nothing was trusted');
    expect(await trusted()).toEqual([]);
  });

  it('does not ask again for a file whose bytes are already pinned', async () => {
    await trustProject(projectPath, { globalPath: globalPath() });
    const p = scripted([]);
    const io = makeIO();
    expect(await runTrust(projectPath, {}, io, tty(p))).toBe(0);
    expect(p.asked).toEqual([]);
    expect(io.out).toContain(`already trusted: ${projectPath}`);
  });

  it('asks again once a trusted file has changed, and says it updated the pin', async () => {
    await trustProject(projectPath, { globalPath: globalPath() });
    await fs.appendFile(projectPath, '  - canonical: Lexicon\n    aliases: [lexican]\n');
    const p = scripted(['y']);
    const io = makeIO();
    expect(await runTrust(projectPath, {}, io, tty(p))).toBe(0);
    expect(p.asked).toHaveLength(1);
    expect(io.out).toContain(`updated ${projectPath}`);
  });
});
