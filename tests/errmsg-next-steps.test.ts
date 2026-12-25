/**
 * Errors that used to stop at "what went wrong": each now carries a
 * `nextStep` (the CLI's second `lexicon:` line and its `--json` nextStep, the
 * MCP tools' `Next step:`) that names the command or file to fix it with.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runPackAdd } from '../src/cli/cmd-pack.js';
import { spawnFailureReason, systemErrorMessage } from '../src/cli/system-error.js';
import { selectImportCandidates } from '../src/core/import-preview.js';
import { addTerm, loadRegistryIndex } from '../src/core/index.js';
import { isInputError, nextStepOf } from '../src/util/errors.js';
import { makeIO } from './helpers.js';

let dir: string;
let globalPath: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'lexicon-errmsg-'));
  globalPath = path.join(dir, 'cfg', 'lexicon.yaml');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const thrown = (run: () => unknown): Promise<Error> =>
  Promise.resolve()
    .then(run)
    .then(() => new Error('expected a refusal'), (e: unknown) => e as Error);

describe('a term the store refuses says how to run the command again', () => {
  it.each([
    ['aliases', { aliases: [''] }, 'leave the empty alias out and run it again, e.g. lexicon add "Ashlr.AI" Ashler Ashlar'],
    ['never', { aliases: [], never: [' '] }, 'leave the empty never word out and run it again, e.g. lexicon add "Ashlr.AI" --never ashlar'],
    ['context', { aliases: [], context: [''] }, 'leave the empty context word out and run it again, e.g. lexicon add "Ashlr.AI" --context fleet'],
  ])('a blank %s entry (an empty shell argument)', async (field, lists, step) => {
    const err = await thrown(() => addTerm({ canonical: 'Ashlr.AI', ...lists }, { cwd: dir, globalPath }));
    expect(err.message).toContain(`term not added: ${field}[0]`);
    expect(isInputError(err)).toBe(true);
    expect(nextStepOf(err)).toBe(step);
  });

  it('a field the schema rejects', async () => {
    const err = await thrown(() => addTerm({ canonical: 'a'.repeat(300), aliases: [] }, { cwd: dir, globalPath }));
    expect(err.message).toMatch(/^term not added: canonical: .*Nothing was written; fix that field and try again\.$/);
    expect(nextStepOf(err)).toBe('change the field named above and run it again (lexicon add --help shows what each field takes; over MCP, call the tool again with the corrected value)');

    const two = await thrown(() => addTerm({ canonical: 'a'.repeat(300), aliases: ['b'.repeat(300)] }, { cwd: dir, globalPath }));
    expect(nextStepOf(two)).toBe('change the fields named above and run it again (lexicon add --help shows what each field takes; over MCP, call the tool again with the corrected value)');
  });

  it('an alias that is also a never word names the command that drops each', async () => {
    await addTerm({ canonical: 'Ashlr.AI', aliases: ['Ashler'], never: ['ash lair'] }, { cwd: dir, globalPath });
    const err = await thrown(() => addTerm({ canonical: 'Ashlr.AI', aliases: ['ash lair'] }, { cwd: dir, globalPath }));
    expect(err.message).toContain('"ash lair" would be both an alias and a never word of "Ashlr.AI"');
    expect(nextStepOf(err)).toBe(
      `keep one of the two: leave "ash lair" out of this command, or first take it off the term ` +
        `(an alias: lexicon remove Ashlr.AI --alias 'ash lair'; a never word: delete it from the file with lexicon edit)`,
    );
  });
});

describe('guided import', () => {
  it('an approved id the preview does not list says how to preview again', () => {
    let err: unknown;
    try {
      selectImportCandidates([], ['f'.repeat(64)]);
    } catch (e) {
      err = e;
    }
    expect(nextStepOf(err)).toBe(
      'nothing was imported: the id is not one this preview lists (the sources changed, or it was mistyped). Preview again with: lexicon import --guided --sources <list> --json, then pass ids from its candidates',
    );
  });
});

describe('pack registry address', () => {
  // Catches: `--registry ftp://host/index.yaml` was resolved as a relative path and reported as a file not found under the working directory.
  it.each(['ftp://example.com/index.yaml', 's3://bucket/index.yaml', 'git://example.com/reg'])('refuses %s as a scheme, not as a missing file', async (source) => {
    const err = await thrown(() => loadRegistryIndex(source));
    const scheme = source.slice(0, source.indexOf(':'));
    expect(err.message).toMatch(new RegExp(`^unsupported registry address ${scheme}://.*: lexicon reads an index over https:// or from a local file, not ${scheme}://$`));
    expect(err.message).not.toContain('not found');
    expect(nextStepOf(err)).toBe('pass the https:// address of the index, or download it and pass the file: lexicon pack search <query> --registry ./index.json');
  });

  it('still reads a file:// address as a local path', async () => {
    const err = await thrown(() => loadRegistryIndex(`file://${path.join(dir, 'nope.yaml')}`));
    expect(err.message).toBe(`registry index not found: ${path.join(dir, 'nope.yaml')}`);
  });
});

describe('a program that could not be started', () => {
  const spawnError = (code: string): Error => Object.assign(new Error(`spawn vim ${code}`), { code, syscall: 'spawn vim', path: 'vim' });

  it('gives the reason in words with the errno kept', () => {
    expect(spawnFailureReason(spawnError('ENOENT'))).toBe('it is not installed or is not on PATH (ENOENT)');
    expect(spawnFailureReason(spawnError('EACCES'))).toBe('it exists but is not executable (EACCES)');
    expect(spawnFailureReason(spawnError('ETIMEDOUT'))).toBe('it did not finish in time (ETIMEDOUT)');
    expect(systemErrorMessage(spawnError('ENOENT'))).toBe('could not start vim: it is not installed or is not on PATH (ENOENT)');
  });

  it('is undefined for a code it has no words for, and for an error that is not a spawn', () => {
    expect(spawnFailureReason(spawnError('EPERM'))).toBeUndefined();
    expect(systemErrorMessage(spawnError('EPERM'))).toBeUndefined();
    expect(spawnFailureReason(Object.assign(new Error("ENOENT: no such file or directory, open '/x'"), { code: 'ENOENT', syscall: 'open', path: '/x' }))).toBeUndefined();
    expect(spawnFailureReason(new Error('plain'))).toBeUndefined();
  });
});

// chmod cannot make a folder unwritable for root, or on Windows.
describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('pack add into a folder that cannot be written', () => {
  // Catches: `lexicon: ai: EACCES: permission denied, open '<lock>'`, Node's raw text, where every other command said `could not open <lock>: permission denied (EACCES)`.
  it('reads as a sentence, in text and under --json, with the chmod that fixes it', async () => {
    const cfg = path.dirname(globalPath);
    mkdirSync(cfg);
    chmodSync(cfg, 0o555);
    try {
      const io = makeIO();
      expect(await runPackAdd(['ai', 'developer'], { globalPath, cwd: dir }, io)).toBe(1);
      const lines = io.err.trimEnd().split('\n');
      expect(lines[0]).toMatch(/^lexicon: ai: could not open .*lexicon\.yaml\.lock: permission denied \(EACCES\)$/);
      expect(lines[1]).toMatch(/^lexicon: permission denied creating a file in .*: make that folder writable by you \(chmod u\+w .*\)/);
      expect(lines[2]).toBe('lexicon: not attempted: developer');
      expect(io.err).not.toContain('EACCES: permission denied, open');

      const json = makeIO();
      expect(await runPackAdd(['ai'], { globalPath, cwd: dir, json: true }, json)).toBe(1);
      const doc = JSON.parse(json.out) as { ok: boolean; ref: string; error: string; nextStep: string };
      expect(doc).toMatchObject({ ok: false, ref: 'ai' });
      expect(doc.error).toMatch(/^could not open .*lexicon\.yaml\.lock: permission denied \(EACCES\)$/);
      expect(doc.nextStep).toContain('chmod u+w');
    } finally {
      chmodSync(cfg, 0o755);
    }
  });
});
