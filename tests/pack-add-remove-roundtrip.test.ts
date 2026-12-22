/**
 * `lexicon pack add` / `pack remove` as a user lives them: what a pack adds,
 * what a second add changes, and that remove takes back the pack's terms
 * without touching the user's own.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runPackAdd, runPackList, runPackRemove } from '../src/cli/cmd-pack.js';
import { runAdd } from '../src/cli/commands.js';
import { loadLexicon } from '../src/core/index.js';
import { makeIO } from './helpers.js';

let tmp: string;
let globalPath: string;
let saved: string | undefined;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-packrt-')));
  globalPath = path.join(tmp, 'lexicon.yaml');
  saved = process.env.LEXICON_PATH;
  process.env.LEXICON_PATH = globalPath;
  await fs.mkdir(path.join(tmp, '.git'));
});

afterEach(async () => {
  if (saved === undefined) delete process.env.LEXICON_PATH;
  else process.env.LEXICON_PATH = saved;
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const terms = async () => (await loadLexicon({ cwd: tmp })).merged.terms;
const base = () => ({ cwd: tmp, globalPath });

describe('pack add / remove', () => {
  it('add installs the pack’s terms and list reports it installed', async () => {
    const io = makeIO();
    expect(await runPackAdd(['voice-tools'], { ...base(), yes: true }, io)).toBe(0);
    expect((await terms()).length).toBeGreaterThan(0);

    const list = makeIO();
    expect(await runPackList({ ...base(), json: true }, list)).toBe(0);
    const doc = JSON.parse(list.out) as { packs: { name: string; installed: boolean }[] };
    expect(doc.packs.find((p) => p.name === 'voice-tools')?.installed).toBe(true);
    expect(doc.packs.filter((p) => p.installed).map((p) => p.name)).toEqual(['voice-tools']);
  });

  it('adding the same pack twice leaves the lexicon unchanged', async () => {
    await runPackAdd(['voice-tools'], { ...base(), yes: true }, makeIO());
    const first = await fs.readFile(globalPath, 'utf8');
    expect(await runPackAdd(['voice-tools'], { ...base(), yes: true }, makeIO())).toBe(0);
    expect(await fs.readFile(globalPath, 'utf8')).toBe(first);
  });

  it('remove takes back the pack’s terms and keeps the user’s own', async () => {
    await runAdd('My Own Term', ['mine own turn'], { cwd: tmp }, makeIO());
    await runPackAdd(['voice-tools'], { ...base(), yes: true }, makeIO());
    expect((await terms()).length).toBeGreaterThan(1);

    expect(await runPackRemove('voice-tools', { ...base(), yes: true }, makeIO())).toBe(0);
    expect((await terms()).map((t) => t.canonical)).toEqual(['My Own Term']);
  });

  it('an unknown pack is refused with a nonzero exit and the lexicon is not created', async () => {
    const io = makeIO();
    expect(await runPackAdd(['no-such-pack'], { ...base(), yes: true }, io)).not.toBe(0);
    expect(io.err).toMatch(/no-such-pack/);
    await expect(fs.access(globalPath)).rejects.toThrow();
  });
});
