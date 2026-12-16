/**
 * The shared exit-codes table (src/cli/exit-codes.ts): one command per code,
 * through the real CLI, plus the table shown in --help and in the README.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EXIT_FAILURE, EXIT_NOT_FOUND, EXIT_OK, EXIT_USAGE, exitCodesHelpText } from '../src/cli/exit-codes.js';
import { SUBPROCESS_CONCURRENCY, execCli, prepareCliEntry } from './helpers.js';

vi.setConfig({ maxConcurrency: SUBPROCESS_CONCURRENCY });

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const home = mkdtempSync(join(tmpdir(), 'lexicon-exit-'));
const lexiconPath = join(home, 'lexicon.yaml');
writeFileSync(lexiconPath, 'version: 1\nterms: []\n');

let cliEntry: string;
let cleanupCli: () => void;
beforeAll(async () => {
  const prepared = await prepareCliEntry();
  cliEntry = prepared.entry;
  cleanupCli = prepared.cleanup;
});
afterAll(() => {
  cleanupCli?.();
  rmSync(home, { recursive: true, force: true });
});

function lexicon(args: string[]) {
  return execCli(cliEntry, ['--cwd', home, ...args], {
    cwd: repoRoot,
    env: { ...process.env, HOME: home, LEXICON_PATH: lexiconPath },
    timeout: 30_000,
  });
}

describe.concurrent('exit codes', () => {
  it('names two numbers: 0 ok, 1 for usage, not found and runtime failure', () => {
    expect([EXIT_OK, EXIT_USAGE, EXIT_NOT_FOUND, EXIT_FAILURE]).toEqual([0, 1, 1, 1]);
  });

  it('0 success: lexicon path', async () => {
    expect((await lexicon(['path'])).status).toBe(EXIT_OK);
  });

  it('1 usage error: an unknown command', async () => {
    expect((await lexicon(['xyzzy'])).status).toBe(EXIT_USAGE);
  });

  it('1 not found: remove a term that is not there, with the same --json shape as before', async () => {
    const r = await lexicon(['remove', 'Nothere', '--json']);
    expect(r.status).toBe(EXIT_NOT_FOUND);
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc.ok).toBe(false);
    expect(doc).not.toHaveProperty('code');
    expect(typeof doc.error).toBe('string');
    expect(typeof doc.nextStep).toBe('string');
  });

  it('1 runtime failure: a --cwd that is not a directory', async () => {
    const r = await execCli(cliEntry, ['--cwd', join(home, 'nope'), 'list'], {
      cwd: repoRoot,
      env: { ...process.env, HOME: home, LEXICON_PATH: lexiconPath },
      timeout: 30_000,
    });
    expect(r.status).toBe(EXIT_FAILURE);
  });

  it('--help and the README both list the codes', async () => {
    expect((await lexicon(['--help'])).stdout).toContain(exitCodesHelpText());
    expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toMatch(/\| 0 \| ok \|\n\| 1 \| failed/);
  });
});
