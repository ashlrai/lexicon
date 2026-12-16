/**
 * A refusal says what to run next, not only what went wrong: the errors here
 * used to stop at one `lexicon: <message>` line (and the generic nextStep
 * under --json). Each carries its own `nextStep`, which `fail` prints on a
 * second line and as the `--json` document's `nextStep`. No stack trace is
 * printed unless --debug or LEXICON_DEBUG=1 asks for it.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runImport } from '../src/cli/cmd-import.js';
import { runTermsAdd } from '../src/cli/cmd-terms.js';
import { runAdd, runExport, runHarvest, runList } from '../src/cli/commands.js';
import { DEFAULT_NEXT_STEP } from '../src/cli/args.js';
import { fail, ownNextStep } from '../src/cli/io.js';
import { parsePackList, unknownSetupApp } from '../src/cli/setup/detect.js';
import { findRegistryEntry, loadRegistryIndex, readRegistryState } from '../src/core/registry.js';
import type { Prompter } from '../src/cli/prompt.js';
import { actionableError, errorMessage, nextStepOf } from '../src/util/errors.js';
import { makeIO } from './helpers.js';

let tmp: string;
let globalPath: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-next-steps-'));
  globalPath = path.join(tmp, 'lexicon.yaml');
  vi.stubEnv('LEXICON_PATH', globalPath);
  vi.stubEnv('LEXICON_DEBUG', '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(tmp, { recursive: true, force: true });
});

/** What a thrown refusal looks like once the CLI has reported it. */
function reported(err: unknown, json = false): { out: string; err: string } {
  const io = makeIO();
  expect(fail(io, err, json)).toBe(1);
  return { out: io.out, err: io.err };
}

async function thrownBy(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (err) {
    return err;
  }
  throw new Error('expected the command to refuse');
}

describe('actionableError and nextStepOf', () => {
  it('carry a next step on a plain Error', () => {
    const err = actionableError('what happened', 'run: lexicon doctor');
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('what happened');
    expect(nextStepOf(err)).toBe('run: lexicon doctor');
  });

  it('find none on anything else', () => {
    expect(nextStepOf(new Error('bare'))).toBeUndefined();
    expect(nextStepOf(Object.assign(new Error('blank'), { nextStep: '' }))).toBeUndefined();
    expect(nextStepOf(Object.assign(new Error('odd'), { nextStep: 7 }))).toBeUndefined();
    expect(nextStepOf({ nextStep: 'not an error' })).toBeUndefined();
    expect(nextStepOf(null)).toBeUndefined();
  });
});

describe('fail', () => {
  it('prints the error, then its next step, and no stack trace', () => {
    const shown = reported(actionableError('what happened', 'run: lexicon doctor'));
    expect(shown.err).toBe('lexicon: what happened\nlexicon: run: lexicon doctor\n');
    expect(shown.out).toBe('');
  });

  it('puts the next step in the --json document', () => {
    const shown = reported(actionableError('what happened', 'run: lexicon doctor'), true);
    expect(JSON.parse(shown.out)).toEqual({ ok: false, error: 'what happened', nextStep: 'run: lexicon doctor' });
  });

  it('keeps the default next step for an error that has none', () => {
    const shown = reported(new Error('bare'), true);
    expect(shown.err).toBe('lexicon: bare\n');
    expect(JSON.parse(shown.out).nextStep).toBe(DEFAULT_NEXT_STEP);
  });

  it('prints the stack only under LEXICON_DEBUG=1', () => {
    vi.stubEnv('LEXICON_DEBUG', '1');
    const shown = reported(actionableError('what happened', 'run: lexicon doctor'));
    expect(shown.err).toContain('lexicon: run: lexicon doctor\n');
    expect(shown.err).toMatch(/\n\s+at /);
  });

  it('still names the pack list for an unknown pack', () => {
    const err = Object.assign(new Error('unknown pack "nope"'), { name: 'PackNotFoundError' });
    expect(ownNextStep(err)).toContain('lexicon pack list');
  });
});

describe('add and terms add', () => {
  it('refuse an empty canonical with an example of a good call', async () => {
    const add = await thrownBy(() => runAdd('  ', [], { globalPath }, makeIO()));
    expect(reported(add).err).toBe(
      'lexicon: canonical must not be empty; nothing was added\nlexicon: pass the spelling you want written, e.g. lexicon add "Ashlr.AI" Ashler Ashlar\n',
    );
    const terms = await thrownBy(() => runTermsAdd(' ', { heard: ['x'], globalPath }, makeIO()));
    expect(reported(terms).err).toContain('lexicon: pass the spelling you want written, e.g. lexicon terms add "Ashlr.AI" --heard Ashler\n');
    await expect(fs.access(globalPath)).rejects.toThrow();
  });

  it('name the non-interactive form when --interactive has no terminal', async () => {
    const err = await thrownBy(() => runAdd('Kubernetes', [], { interactive: true, globalPath }, makeIO()));
    expect(reported(err, true)).toMatchObject({
      err: 'lexicon: add --interactive needs a terminal (stdin and stdout must be a TTY); nothing was added\nlexicon: pass the aliases as arguments instead: lexicon add Kubernetes <alias...>\n',
    });
    expect(JSON.parse(reported(err, true).out).nextStep).toBe('pass the aliases as arguments instead: lexicon add Kubernetes <alias...>');
  });

  it('say which flag to drop when --interactive meets --json', async () => {
    const err = await thrownBy(() => runAdd('Kubernetes', [], { interactive: true, json: true, globalPath }, makeIO(), {} as Prompter));
    expect(err).toMatchObject({
      message: 'add: --interactive and --json cannot be combined (the prompts would be mixed into the JSON); nothing was added',
      nextStep: expect.stringContaining('lexicon add Kubernetes <alias...> --json'),
    });
  });
});

describe('harvest', () => {
  it('names both ways on when --interactive has no terminal', async () => {
    const err = await thrownBy(() => runHarvest(tmp, { interactive: true, globalPath }, makeIO(), { isInteractive: () => false }));
    expect(err).toMatchObject({
      message: 'harvest --interactive needs a terminal (stdin and stdout must be a TTY); nothing was added',
      nextStep: 'run lexicon harvest to list the candidates, or lexicon harvest --add --yes to add every one without prompts',
    });
  });

  it('says which flag to drop when --interactive meets --json', async () => {
    const err = await thrownBy(() => runHarvest(tmp, { interactive: true, json: true, globalPath }, makeIO(), { isInteractive: () => true }));
    expect(err).toMatchObject({
      message: expect.stringContaining('harvest: --interactive and --json cannot be combined'),
      nextStep: expect.stringContaining('lexicon harvest --json'),
    });
  });
});

describe('integer options given to a handler directly', () => {
  it('show a value that would be accepted', async () => {
    expect(await thrownBy(() => runList({ limit: '0' }, makeIO()))).toMatchObject({
      message: '--limit must be a positive integer',
      nextStep: 'pass a whole number of 1 or more, e.g. --limit 50',
    });
    expect(await thrownBy(() => runList({ offset: '-1' }, makeIO()))).toMatchObject({
      message: '--offset must be a whole number (0 or more)',
      nextStep: 'pass 0 to start at the first item, or a count to skip, e.g. --offset 50',
    });
    expect(await thrownBy(() => runExport('csv', { limit: '10001' }, makeIO()))).toMatchObject({
      message: '--limit must be at most 10000',
      nextStep: 'pass a whole number from 1 to 10000, e.g. --limit 50',
    });
  });
});

describe('import', () => {
  it('says where a relative path resolves and how to pipe, for a file that is not there', async () => {
    const err = await thrownBy(() => runImport('nope.csv', { cwd: tmp }, makeIO()));
    const shown = reported(err, true);
    expect(JSON.parse(shown.out)).toEqual({
      ok: false,
      error: `file not found: ${path.join(tmp, 'nope.csv')}`,
      nextStep: expect.stringContaining('lexicon import -'),
    });
    expect(shown.err.split('\n')[1]).toMatch(/^lexicon: check the path \(a relative one resolves against the current directory, or --cwd\)/);
  });

  it('points a directory at the file inside it or the guided import', async () => {
    const err = await thrownBy(() => runImport('.', { cwd: tmp }, makeIO()));
    expect(err).toMatchObject({
      message: `expected a file, got a directory: ${tmp}`,
      nextStep: expect.stringContaining('lexicon import --guided'),
    });
  });

  it('lists the sources for an unknown --source, and the categories for an unknown --category', async () => {
    const read = async (): Promise<string> => 'Ashlr.AI,Ashler\n';
    const source = await thrownBy(() => runImport('terms.csv', { format: 'csv', cwd: tmp, source: 'nope' as never }, makeIO(), read));
    expect(source).toMatchObject({
      message: expect.stringMatching(/^unknown source "nope" \(expected one of: /),
      nextStep: expect.stringMatching(/^pass one of .* to --source, or leave --source out$/),
    });
    const category = await thrownBy(() => runImport('terms.csv', { format: 'csv', cwd: tmp, category: 'nope' }, makeIO(), read));
    expect(category).toMatchObject({
      message: expect.stringMatching(/^unknown category "nope"/),
      nextStep: expect.stringContaining('lexicon list --category brand'),
    });
    await expect(fs.access(globalPath)).rejects.toThrow();
  });
});

describe('setup', () => {
  it('names a good --app and the way to skip the export', () => {
    expect(unknownSetupApp('dragon')).toMatchObject({
      message: 'unknown app "dragon" (expected one of: wispr, superwhisper, macos, none)',
      nextStep: 'pass one of them, e.g. --app wispr, or --app none to skip the dictation export; lexicon export lists every other format',
    });
  });

  it('names --no-packs and the pack list for an unknown --packs name', () => {
    expect(() => parsePackList('developer,nope', ['developer'])).toThrow(
      expect.objectContaining({
        message: 'unknown pack "nope" (expected one of: developer, none)',
        nextStep: 'pass a comma-separated list of those names to --packs (lexicon pack list describes each), or --no-packs to skip them',
      }),
    );
  });
});

describe('registry', () => {
  it('says what --registry takes when the index is not there', async () => {
    const missing = path.join(tmp, 'index.yaml');
    const err = await thrownBy(() => loadRegistryIndex(missing));
    expect(reported(err).err).toBe(
      `lexicon: registry index not found: ${missing}\nlexicon: check the --registry path (a relative one resolves against the current directory); it takes a registry index file (a local path or file:// URL) or an https:// URL\n`,
    );
  });

  it('points an unknown ref at pack search', () => {
    expect(() => findRegistryEntry({ packs: [] } as never, 'example/neurology')).toThrow(
      expect.objectContaining({
        message: 'unknown pack "example/neurology" in this registry (known: none)',
        nextStep: expect.stringContaining('lexicon pack search <query> --registry <index>'),
      }),
    );
  });

  it('names the file and the reset for state that is not JSON at all', async () => {
    const file = path.join(tmp, 'registry', 'registry.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{ not json');
    const err = await thrownBy(() => readRegistryState({ globalPath }));
    expect(errorMessage(err)).toContain(`invalid registry state at ${file}: `);
    // The raw SyntaxError used to reach the user with no file named and no way forward.
    expect(nextStepOf(err)).toContain('remove it');
    expect(reported(err).err).toContain('lexicon pack list');
  });

  it('names the file and the reset for state that is not a pack record', async () => {
    const file = path.join(tmp, 'registry', 'registry.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '[]');
    const err = await thrownBy(() => readRegistryState({ globalPath }));
    expect(err).toMatchObject({
      message: expect.stringContaining(`invalid registry state at ${file}: expected { "packs"`),
      nextStep: expect.stringContaining('lexicon pack list'),
    });
  });

  it('says the record belongs to another scope when it does, and what to do', async () => {
    const file = path.join(tmp, 'registry', 'registry.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ target: '/elsewhere/lexicon.yaml', scope: 'global', packs: {} }));
    const err = await thrownBy(() => readRegistryState({ globalPath }));
    expect(errorMessage(err)).toContain('different or unknown installation scope');
    expect(nextStepOf(err)).toContain('lexicon pack list');
  });
});
