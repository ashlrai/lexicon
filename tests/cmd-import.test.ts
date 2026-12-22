/**
 * `lexicon import <file>`: what a user sees and what lands in the lexicon.
 * The handlers run against real files in a temp directory (no core mock), so
 * these pin the command's contract: the report, the dry run that matches the
 * real run, the refusals, and the commander action's exit codes.
 */
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_IMPORT_BYTES, runImport, runImportCli } from '../src/cli/cmd-import.js';
import type { ImportCliOptions, ImportReport } from '../src/cli/cmd-import.js';
import type { ImportGuidedOptions } from '../src/cli/cmd-import-guided.js';
import { readLexiconFile } from '../src/core/index.js';
import { makeIO } from './helpers.js';

const DICTIONARY = 'Ashlr: ashler, ashlar\nVercel: versel\n: orphan\n';

describe('lexicon import', () => {
  let dir: string;
  let globalPath: string;
  let savedPath: string | undefined;
  let savedExitCode: typeof process.exitCode;

  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-import-')));
    globalPath = path.join(dir, 'config', 'lexicon.yaml');
    savedPath = process.env.LEXICON_PATH;
    process.env.LEXICON_PATH = globalPath;
    savedExitCode = process.exitCode;
    process.exitCode = undefined;
    await fs.writeFile(path.join(dir, 'words.txt'), DICTIONARY);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.exitCode = savedExitCode;
    if (savedPath === undefined) delete process.env.LEXICON_PATH;
    else process.env.LEXICON_PATH = savedPath;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const report = (out: string): ImportReport & { ok: boolean } => JSON.parse(out) as ImportReport & { ok: boolean };
  const globalTerms = async () => (await readLexiconFile(globalPath, 'global')).lexicon.terms;

  describe('a file import', () => {
    it('writes every term, stamps the source, and says what it did', async () => {
      const io = makeIO();
      expect(await runImport('words.txt', { cwd: dir }, io)).toBe(0);
      const terms = await globalTerms();
      expect(terms.map((t) => [t.canonical, t.aliases, t.source])).toEqual([
        ['Ashlr', ['ashler', 'ashlar'], 'import'],
        ['Vercel', ['versel'], 'import'],
      ]);
      expect(io.out).toContain(`imported 2 terms (2 new, 0 merged, 1 skipped) into global lexicon ${globalPath} [text]`);
      // The row that produced no term is named by line, on stderr.
      expect(io.err).toBe('lexicon: skipped line 3: empty canonical\n');
    });

    it('a second import of the same file merges instead of duplicating', async () => {
      await runImport('words.txt', { cwd: dir }, makeIO());
      const io = makeIO();
      expect(await runImport('words.txt', { cwd: dir, json: true }, io)).toBe(0);
      const doc = report(io.out);
      expect(doc).toMatchObject({ ok: true, format: 'text', scope: 'global', dryRun: false, path: globalPath });
      expect(doc.counts).toEqual({ total: 2, created: 0, merged: 2, skipped: 1 });
      expect(doc.terms.every((t) => t.created === false)).toBe(true);
      expect(await globalTerms()).toHaveLength(2);
      // Under --json the skipped rows are in the document, not on stderr.
      expect(doc.skipped).toEqual([{ line: 3, reason: 'empty canonical' }]);
      expect(io.err).toBe('');
    });

    it('--dry-run reports the same rows as the real run and writes nothing', async () => {
      const dry = makeIO();
      expect(await runImport('words.txt', { cwd: dir, dryRun: true, json: true }, dry)).toBe(0);
      await expect(fs.access(globalPath)).rejects.toThrow();
      const real = makeIO();
      await runImport('words.txt', { cwd: dir, json: true }, real);
      const { dryRun: wasDry, ...planned } = report(dry.out);
      const { dryRun: wasReal, ...done } = report(real.out);
      expect([wasDry, wasReal]).toEqual([true, false]);
      expect(planned).toEqual(done);

      // Once the terms exist, the preview says merged, not new.
      const again = makeIO();
      await runImport('words.txt', { cwd: dir, dryRun: true }, again);
      expect(again.out).toMatch(/Ashlr\s+ashler, ashlar\s+merged/);
      expect(again.out).toContain('dry run (text): would have imported 2 terms (0 new, 2 merged, 1 skipped)');
    });

    it('--category fills in only the terms that carry none', async () => {
      await fs.writeFile(path.join(dir, 'terms.csv'), 'canonical,alias,category\nAshlr,ashler,brand\nLocus,lucas,\n');
      expect(await runImport('terms.csv', { cwd: dir, category: 'product' }, makeIO())).toBe(0);
      expect((await globalTerms()).map((t) => [t.canonical, t.category])).toEqual([
        ['Ashlr', 'brand'],
        ['Locus', 'product'],
      ]);
    });

    it('--source replaces the default stamp', async () => {
      await runImport('words.txt', { cwd: dir, source: 'user' }, makeIO());
      expect((await globalTerms()).map((t) => t.source)).toEqual(['user', 'user']);
    });

    it('a file with no terms is a success that says so', async () => {
      await fs.writeFile(path.join(dir, 'empty.txt'), '\n\n');
      const io = makeIO();
      expect(await runImport('empty.txt', { cwd: dir }, io)).toBe(0);
      expect(io.out).toBe('nothing to import (text): imported 0 terms (0 new, 0 merged, 0 skipped)\n');
      expect(io.err).toBe('lexicon: the file holds no text terms (it is empty, or only a header row); check it is the dictionary export, or name the format with --format <name> (see lexicon import --help)\n');
      await expect(fs.access(globalPath)).rejects.toThrow();
    });

    it('detects the format from the content, and an explicit format overrides it', async () => {
      await fs.writeFile(path.join(dir, 'flow.csv'), 'word,replacement\nashler,Ashlr\n');
      const auto = makeIO();
      await runImport('flow.csv', { cwd: dir, dryRun: true, json: true }, auto);
      expect(report(auto.out)).toMatchObject({ format: 'wispr', terms: [{ canonical: 'Ashlr', aliases: ['ashler'] }] });
      const forced = makeIO();
      await runImport('flow.csv', { cwd: dir, dryRun: true, json: true, format: 'text' }, forced);
      expect(report(forced.out).format).toBe('text');
    });

    it('an unknown format is refused with the list of formats, on both channels under --json', async () => {
      const io = makeIO();
      expect(await runImport('words.txt', { cwd: dir, format: 'docx', json: true }, io)).toBe(1);
      expect(JSON.parse(io.out)).toMatchObject({ ok: false, error: 'unknown import format "docx"' });
      expect(JSON.parse(io.out).nextStep).toMatch(/wispr.*espanso.*text/);
      expect(io.err).toMatch(/unknown import format "docx"[\s\S]*superwhisper/);
      await expect(fs.access(globalPath)).rejects.toThrow();
    });
  });

  describe('--project', () => {
    let repo: string;

    beforeEach(async () => {
      repo = path.join(dir, 'repo');
      await fs.mkdir(path.join(repo, 'pkg'), { recursive: true });
      execFileSync('git', ['init', '-q', repo]);
      await fs.writeFile(path.join(repo, 'pkg', 'words.txt'), DICTIONARY);
    });

    it('creates the project lexicon at the git root, not in the global file', async () => {
      const io = makeIO();
      expect(await runImport('words.txt', { cwd: path.join(repo, 'pkg'), project: true, json: true }, io)).toBe(0);
      const projectPath = path.join(repo, '.lexicon.yaml');
      expect(report(io.out)).toMatchObject({ scope: 'project', path: projectPath, counts: { created: 2 } });
      expect((await readLexiconFile(projectPath, 'project')).lexicon.terms.map((t) => t.canonical)).toEqual(['Ashlr', 'Vercel']);
      await expect(fs.access(globalPath)).rejects.toThrow();
    });

    it('--dry-run names the file the real run would create, before it exists', async () => {
      const projectPath = path.join(repo, '.lexicon.yaml');
      const json = makeIO();
      expect(await runImport('words.txt', { cwd: path.join(repo, 'pkg'), project: true, dryRun: true, json: true }, json)).toBe(0);
      expect(report(json.out)).toMatchObject({ scope: 'project', path: projectPath, counts: { created: 2, merged: 0 } });
      const text = makeIO();
      await runImport('words.txt', { cwd: path.join(repo, 'pkg'), project: true, dryRun: true }, text);
      expect(text.out).toContain(`would have imported 2 terms (2 new, 0 merged, 1 skipped) into project lexicon ${projectPath}`);
      await expect(fs.access(projectPath)).rejects.toThrow();
    });
  });

  describe('reading the input', () => {
    it('reads a non-UTF-8 export by its real encoding', async () => {
      await fs.writeFile(path.join(dir, 'utf16.txt'), Buffer.from('﻿Zoë: zoey\n', 'utf16le'));
      expect(await runImport('utf16.txt', { cwd: dir, format: 'text' }, makeIO())).toBe(0);
      expect((await globalTerms()).map((t) => t.canonical)).toEqual(['Zoë']);
    });

    it('`-` reads the export from stdin', async () => {
      vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from([Buffer.from('Ashlr: ash'), Buffer.from('ler\n')]) as unknown as typeof process.stdin);
      const io = makeIO();
      expect(await runImport('-', { cwd: dir, json: true }, io)).toBe(0);
      expect(report(io.out)).toMatchObject({ format: 'text', terms: [{ canonical: 'Ashlr', aliases: ['ashler'], created: true }] });
    });

    it('refuses stdin over the import limit instead of buffering it', async () => {
      const chunk = Buffer.alloc(1024 * 1024, 0x61);
      const chunks = Array.from({ length: MAX_IMPORT_BYTES / chunk.length + 1 }, () => chunk);
      vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from(chunks) as unknown as typeof process.stdin);
      await expect(runImport('-', { cwd: dir }, makeIO())).rejects.toThrow(/stdin exceeds the \d+ byte \(8 MB\) import limit/);
    });

    it('refuses a file over the import limit by its size, naming the file', async () => {
      const big = path.join(dir, 'big.txt');
      const handle = await fs.open(big, 'w');
      await handle.truncate(MAX_IMPORT_BYTES + 1);
      await handle.close();
      await expect(runImport('big.txt', { cwd: dir }, makeIO())).rejects.toThrow(`${big} is ${MAX_IMPORT_BYTES + 1} bytes, over the`);
      await expect(fs.access(globalPath)).rejects.toThrow();
    });

    it('an injected reader cannot get past the limit either', async () => {
      const huge = 'a'.repeat(MAX_IMPORT_BYTES + 1);
      await expect(runImport('words.txt', { cwd: dir }, makeIO(), async () => huge)).rejects.toThrow(/import limit/);
    });
  });

  describe('the commander action', () => {
    const program = () => ({ opts: () => ({ cwd: dir }) });
    const act = async (file: string | undefined, formatArg: string | undefined, opts: ImportCliOptions & ImportGuidedOptions) => {
      const io = makeIO();
      await runImportCli(program(), io, file, formatArg, opts);
      return { io, exitCode: process.exitCode };
    };

    it('imports relative to the global --cwd and leaves the exit code alone on success', async () => {
      const { io, exitCode } = await act('words.txt', undefined, {});
      expect(exitCode).toBeUndefined();
      expect(io.out).toContain('imported 2 terms');
      expect(await globalTerms()).toHaveLength(2);
    });

    it('takes the format as the second argument', async () => {
      await fs.writeFile(path.join(dir, 'flow.csv'), 'word,replacement\nashler,Ashlr\n');
      const { io } = await act('flow.csv', 'wispr', { dryRun: true, json: true });
      expect(report(io.out)).toMatchObject({ format: 'wispr', dryRun: true });
    });

    it('exits 1 with the three ways in when no file is given', async () => {
      const { io, exitCode } = await act(undefined, undefined, {});
      expect(exitCode).toBe(1);
      expect(io.err).toMatch(/import needs an input file or - to read from stdin/);
      expect(io.err).toMatch(/lexicon import --guided/);
      expect(io.out).toBe('');
    });

    it('refuses a file together with --guided, as JSON under --json', async () => {
      const { io, exitCode } = await act('words.txt', undefined, { guided: true, json: true });
      expect(exitCode).toBe(1);
      expect(JSON.parse(io.out)).toMatchObject({ ok: false, error: expect.stringMatching(/--guided takes no file argument/) });
      await expect(fs.access(globalPath)).rejects.toThrow();
    });

    it('refuses two different formats, and a guided-only flag on a file import, before touching the lexicon', async () => {
      const twice = await act('words.txt', 'text', { format: 'csv' });
      expect(twice.exitCode).toBe(1);
      expect(twice.io.err).toMatch(/the format is given twice \("text" and --format "csv"\)/);
      process.exitCode = undefined;
      const stray = await act('words.txt', undefined, { yes: true });
      expect(stray.exitCode).toBe(1);
      expect(stray.io.err).toMatch(/--yes applies only with --guided/);
      await expect(fs.access(globalPath)).rejects.toThrow();
    });

    it('exits 1 on an unknown format', async () => {
      const { exitCode } = await act('words.txt', 'docx', {});
      expect(exitCode).toBe(1);
    });
  });
});
