/**
 * Exit code for an unknown command.
 *
 * This file intentionally does not mock the core: the unknown-command handler
 * lives in program.ts and only Commander participates, so mocking core would
 * break the behaviour we are testing.
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execCli, prepareCliEntry } from './helpers.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let cliEntry: string;
let cleanupCli: () => void;

beforeAll(async () => {
  const prepared = await prepareCliEntry();
  cliEntry = prepared.entry;
  cleanupCli = prepared.cleanup;
});
afterAll(() => cleanupCli?.());

/** Spawn the real CLI and return status + stdout/stderr. */
function lexicon(args: string[]) {
  return execCli(cliEntry, args, {
    cwd: repoRoot,
    env: { ...process.env },
    timeout: 15_000,
  });
}

describe.concurrent('lexicon <unknown-command>', () => {
  it('exits non-zero when given a command that does not exist', async () => {
    const r = await lexicon(['xyzzy']);
    expect(r.status).toBeTypeOf('number');
    expect(r.status).not.toBe(0);
  });

  it('prints a plain "unknown command" message on stderr', async () => {
    const r = await lexicon(['foobar']);
    expect(r.stderr).toContain('unknown command');
  });

  it('exits non-zero for any nonsense string as a top-level command', async () => {
    const r = await lexicon(['qzxsw']);
    expect(r.status).not.toBe(0);
  });
});
