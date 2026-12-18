/**
 * Behavior pins for src/cli/commands.ts over the real store (temp HOME and a
 * real lexicon file): the `add --interactive` walkthrough and its cancel
 * path, the `remove --alias` miss hints, the `normalize --min-confidence`
 * refusal, and `list --offset` past the end. These run every command a user
 * types; the surfaces here were the least covered in the file.
 */
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readLexiconFile } from '../src/core/store.js';
import { runAdd, runList, runNormalize, runRemove } from '../src/cli/commands.js';
import { PromptClosedError } from '../src/cli/prompt.js';
import { nextStepOf } from '../src/util/errors.js';
import { makeIO, scripted } from './helpers.js';
import type { Prompter } from '../src/cli/prompt.js';

let tmp: string;
let home: string;
let globalPath: string;
let savedEnv: Record<string, string | undefined>;

const ENV_KEYS = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'LEXICON_PATH'];

beforeEach(() => {
  tmp = path.join(os.tmpdir(), `lexicon-cmd-${process.pid}-${Math.random().toString(36).slice(2)}`);
  home = path.join(tmp, 'home');
  globalPath = path.join(home, 'lexicon.yaml');
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, '.config');
  process.env.LEXICON_PATH = globalPath;
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function writeLexicon(body: string): Promise<void> {
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(globalPath, body);
}

const ONE_TERM = 'version: 1\nterms:\n  - canonical: "Ashlr.AI"\n    aliases: ["Ashler"]\n    category: brand\n';

/** A prompter whose input is already closed: every method throws PromptClosedError. */
const closedPrompter = (after: (call: 'ask' | 'choose') => void = () => undefined): Prompter => ({
  ask: async () => {
    after('ask');
    throw new PromptClosedError();
  },
  confirm: async () => {
    throw new PromptClosedError();
  },
  choose: async () => {
    after('choose');
    throw new PromptClosedError();
  },
  close: () => undefined,
});

describe('lexicon add --interactive', () => {
  it('walks the checklist, the extra aliases, then phonetic and category', async () => {
    const io = makeIO();
    const p = scripted([[3], 'Cooper Netties', 'ASH-ler', 'brand']);
    const code = await runAdd('Ashlr.AI', [], { interactive: true, cwd: tmp }, io, p);
    expect(code).toBe(0);

    // The prompt sequence and the defaults each was offered.
    expect(p.asked).toEqual([
      'aliases for Ashlr.AI (what STT is likely to write)',
      'more aliases (comma-separated, Enter for none)',
      'phonetic hint (e.g. ASH-ler, Enter for none)',
      'category (brand|person|product|acronym|identifier|place|other)',
    ]);
    expect(p.defaults).toEqual([undefined, undefined, '', 'other']);

    const file = await readLexiconFile(globalPath, 'global');
    const term = file.lexicon.terms.find((t) => t.canonical === 'Ashlr.AI');
    // Choice 3 of the "Ashlr.AI" suggestions is "Ashler"; only what was kept
    // and the extra answer are saved, never the unticked suggestions.
    expect(term).toMatchObject({ aliases: ['Ashler', 'Cooper Netties'], phonetic: 'ASH-ler', category: 'brand' });

    const out = io.out;
    expect(out).toContain('created');
    expect(out).toContain('Ashlr.AI');
    expect(out).toContain('aliases: Ashler, Cooper Netties');
    // Interactive picks are not marked "(suggested)": the user chose them.
    expect(out).not.toContain('suggested');
  });

  it('drops extra aliases that repeat the canonical or a kept suggestion', async () => {
    const io = makeIO();
    // Kept: "Ashlr AI" (1) and "Ashler" (3). The extra line repeats both
    // (in another case) plus the canonical itself; only "extra-alias" is new.
    const p = scripted([[1, 3], 'Ashler, extra-alias, ashler, ASHLR.AI', '', 'other']);
    expect(await runAdd('Ashlr.AI', [], { interactive: true, cwd: tmp }, io, p)).toBe(0);

    const file = await readLexiconFile(globalPath, 'global');
    const term = file.lexicon.terms.find((t) => t.canonical === 'Ashlr.AI');
    expect(term?.aliases).toEqual(['Ashlr AI', 'Ashler', 'extra-alias']);
  });

  it('with aliases already given it skips the checklist but still asks phonetic and category', async () => {
    const io = makeIO();
    const p = scripted(['', 'acronym']);
    expect(await runAdd('Kubernetees', ['k8s'], { interactive: true, cwd: tmp }, io, p)).toBe(0);
    expect(p.asked).toEqual([
      'phonetic hint (e.g. ASH-ler, Enter for none)',
      'category (brand|person|product|acronym|identifier|place|other)',
    ]);
    const term = (await readLexiconFile(globalPath, 'global')).lexicon.terms.find((t) => t.canonical === 'Kubernetees');
    expect(term).toMatchObject({ aliases: ['k8s'], category: 'acronym' });
    expect(term?.phonetic).toBeUndefined();
  });

  it('ctrl-D at the checklist exits 0 and adds nothing', async () => {
    const io = makeIO();
    const code = await runAdd('Ashlr.AI', [], { interactive: true, cwd: tmp }, io, closedPrompter());
    expect(code).toBe(0);
    expect(io.out).toContain('input closed before Ashlr.AI was saved; nothing was added');
    expect(existsSync(globalPath)).toBe(false);
  });

  it('ctrl-D at a later prompt exits 0 and adds nothing', async () => {
    const io = makeIO();
    let calls = 0;
    const p: Prompter = {
      choose: async (_q, choices) => [choices[0].value],
      ask: async () => {
        calls += 1;
        if (calls === 2) throw new PromptClosedError();
        return '';
      },
      confirm: async () => {
        throw new PromptClosedError();
      },
      close: () => undefined,
    };
    const code = await runAdd('Ashlr.AI', [], { interactive: true, cwd: tmp }, io, p);
    expect(code).toBe(0);
    expect(io.out).toContain('input closed before Ashlr.AI was saved; nothing was added');
    expect(existsSync(globalPath)).toBe(false);
  });

  it('refuses --interactive with --json, and -i without a terminal', async () => {
    await expect(runAdd('X', [], { interactive: true, json: true, cwd: tmp }, makeIO(), scripted([]))).rejects.toThrow(
      '--interactive and --json cannot be combined',
    );
    const noTty = await runAdd('X', [], { interactive: true, cwd: tmp }, makeIO()).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(noTty).toBeInstanceOf(Error);
    expect((noTty as Error).message).toContain('needs a terminal');
    expect(nextStepOf(noTty)).toContain('pass the aliases as arguments instead');
    expect(existsSync(globalPath)).toBe(false);
  });
});

describe('lexicon remove --alias misses', () => {
  beforeEach(() => writeLexicon(`${ONE_TERM}  - canonical: Locus\n    aliases: []\n`));

  it('names the aliases the term does have', async () => {
    const io = makeIO();
    const code = await runRemove('Ashlr.AI', { alias: 'nope', cwd: tmp }, io);
    expect(code).toBe(1);
    const err = io.err;
    expect(err).toContain('"nope" is not an alias of "Ashlr.AI"');
    expect(err).toContain('the aliases of "Ashlr.AI" are: Ashler');
    expect(err).toContain('lexicon remove Ashlr.AI --alias <alias>');
  });

  it('says how to remove a term that holds no aliases', async () => {
    const io = makeIO();
    const code = await runRemove('Locus', { alias: 'x', cwd: tmp }, io);
    expect(code).toBe(1);
    expect(io.err).toContain('"Locus" has no aliases; to remove the term itself, run lexicon remove Locus');
  });

  it('points at list --query when no loaded file holds the term', async () => {
    const io = makeIO();
    const code = await runRemove('Nope', { alias: 'x', cwd: tmp }, io);
    expect(code).toBe(1);
    expect(io.err).toContain('run lexicon list --query Nope to see the exact spellings');
  });

  it('under --json a miss is the same failure document as everywhere else', async () => {
    const io = makeIO();
    const code = await runRemove('Ashlr.AI', { alias: 'nope', cwd: tmp, json: true }, io);
    expect(code).toBe(1);
    const doc = JSON.parse(io.out.trim()) as Record<string, unknown>;
    expect(doc).toMatchObject({ ok: false, canonical: 'Ashlr.AI', alias: 'nope', removed: false });
    expect(doc.error).toContain('"nope" is not an alias of "Ashlr.AI"');
    expect(doc.nextStep).toContain('the aliases of "Ashlr.AI" are: Ashler');
  });
});

describe('lexicon normalize --min-confidence', () => {
  it.each(['2', '-1', '1.5', 'abc', '', '   '])('refuses %j without reading stdin', async (bad) => {
    const io = makeIO();
    const readInput = vi.fn(async () => 'text that must not be consumed');
    const code = await runNormalize([], { minConfidence: bad }, io, readInput);
    expect(code).toBe(1);
    expect(io.err).toContain('--min-confidence must be a number between 0 and 1');
    expect(io.err).toContain('pass a value from 0 to 1');
    expect(readInput).not.toHaveBeenCalled();
  });

  it('prints the refusal as the --json failure document', async () => {
    const io = makeIO();
    const code = await runNormalize([], { minConfidence: 'nope', json: true }, io, async () => '');
    expect(code).toBe(1);
    const doc = JSON.parse(io.out.trim()) as Record<string, unknown>;
    expect(doc).toMatchObject({ ok: false });
    expect(doc.error).toContain('--min-confidence must be a number between 0 and 1');
  });

  it('applies a boundary value to real corrections', async () => {
    await writeLexicon(ONE_TERM);
    const io = makeIO();
    const code = await runNormalize(['ping', 'Ashler'], { minConfidence: '0.8', cwd: tmp }, io);
    expect(code).toBe(0);
    expect(io.out).toBe('ping Ashlr.AI\n');
  });
});

describe('lexicon list --offset past the end', () => {
  it('says how many terms the filters did match', async () => {
    await writeLexicon(ONE_TERM);
    const io = makeIO();
    const code = await runList({ offset: 5, cwd: tmp }, io);
    expect(code).toBe(0);
    expect(io.out).toContain('No term at offset 5: only 1 term matched, at offset 0.');
  });
});
