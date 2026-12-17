/**
 * `lexicon import` as a user drives it: the command-line dispatch (which
 * argument combinations run, which are refused) and reading from stdin.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runImportCli } from '../src/cli/cmd-import.js';
import { makeIO } from './helpers.js';

let tmp: string;
let globalPath: string;
let savedExitCode: typeof process.exitCode;
const program = { opts: () => ({}) };

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-import-cli-'));
  globalPath = path.join(tmp, 'lexicon.yaml');
  vi.stubEnv('LEXICON_PATH', globalPath);
  savedExitCode = process.exitCode;
  process.exitCode = undefined;
});

afterEach(async () => {
  process.exitCode = savedExitCode;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await fs.rm(tmp, { recursive: true, force: true });
});

function pipeStdin(text: string): void {
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from([Buffer.from(text)]) as unknown as typeof process.stdin);
}

describe('lexicon import dispatch', () => {
  it('refuses to run with no file and says how to preview one', async () => {
    const io = makeIO();
    await runImportCli(program, io, undefined, undefined, {});
    expect(process.exitCode).toBe(1);
    expect(io.err).toContain('import needs an input file or - to read from stdin');
    expect(io.err).toContain('--dry-run');
  });

  it('refuses --guided with a file instead of ignoring one of them', async () => {
    const io = makeIO();
    await runImportCli(program, io, 'terms.csv', undefined, { guided: true });
    expect(process.exitCode).toBe(1);
    expect(io.err).toContain('--guided takes no file argument');
  });

  it('refuses a guided-only flag on a file import', async () => {
    const io = makeIO();
    await runImportCli(program, io, 'terms.csv', undefined, { yes: true } as never);
    expect(process.exitCode).toBe(1);
    expect(io.err).toContain('--yes applies only with --guided');
  });

  it('refuses a format named twice with different values', async () => {
    const io = makeIO();
    await runImportCli(program, io, 'terms.csv', 'csv', { format: 'json' });
    expect(process.exitCode).toBe(1);
    expect(io.err).toContain('the format is given twice');
  });
});

describe('lexicon import from stdin', () => {
  const CSV = 'canonical,alias\nQuillwright,quill right\nQuillwright,quil wright\n';

  it('previews piped input without writing the lexicon', async () => {
    pipeStdin(CSV);
    const io = makeIO();
    await runImportCli(program, io, '-', 'csv', { dryRun: true });
    expect(process.exitCode).toBeUndefined();
    expect(io.out).toContain('Quillwright');
    expect(io.out).toContain('dry run (csv): would have imported 1 terms (1 new');
    await expect(fs.stat(globalPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('writes piped input into the lexicon and lists its aliases', async () => {
    pipeStdin(CSV);
    const io = makeIO();
    await runImportCli(program, io, '-', 'csv', {});
    expect(process.exitCode).toBeUndefined();
    expect(io.out).toContain('imported 1 terms (1 new, 0 merged, 0 skipped)');
    const saved = await fs.readFile(globalPath, 'utf8');
    expect(saved).toContain('Quillwright');
    expect(saved).toContain('quill right');
    expect(saved).toContain('quil wright');
  });

  it('refuses piped input over the size cap before parsing it', async () => {
    const big = Buffer.alloc(8 * 1024 * 1024 + 1, 0x61);
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from([big]) as unknown as typeof process.stdin);
    const io = makeIO();
    await expect(runImportCli(program, io, '-', 'csv', {})).rejects.toMatchObject({
      message: expect.stringContaining('stdin exceeds the'),
    });
    await expect(fs.stat(globalPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
