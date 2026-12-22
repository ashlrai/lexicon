/**
 * `lexicon import <file> [format]`: bring an existing dictionary (Wispr Flow,
 * Superwhisper, macOS Text Replacement, espanso, markdown, plain text, CSV, or a lexicon
 * file) into the global or project lexicon in one command. The handler lives in
 * runImport so it is unit-testable; registerImportCommands only wires commander.
 */
import { existsSync, promises as fs } from 'node:fs';
import { MAX_IMPORT_BYTES } from './import-limit.js';
import path from 'node:path';
import {
  IMPORT_FORMATS,
  IMPORT_FORMAT_INFO,
  addTerm,
  decodeImportBytes,
  defaultProjectPath,
  findTerm,
  importLexicon,
  isImportFormat,
  readLexiconFile,
  resolvePaths,
} from '../core/index.js';
import type { ImportFormat, ImportResult, Term, TermScope, TermSource } from '../core/index.js';
import { TERM_SOURCES } from '../core/index.js';
import { CliRefusal, jsonOk, parseCategory, printJsonError, readStdinBytes, refuse, renderTable, resolveCwd, safe } from './io.js';
import type { CommonOptions, IO } from './io.js';
import { runImportGuided } from './cmd-import-guided.js';
import type { ImportGuidedOptions } from './cmd-import-guided.js';
import { InputError, errorCode, errorMessage, isInputError, nextStepOf } from '../util/errors.js';
import { plural } from '../util/text.js';
import { printJson } from './args.js';

export interface ImportCliOptions extends CommonOptions {
  /** Import format; `auto` (default) sniffs the content. */
  format?: string;
  /** Write to the project lexicon instead of the global one. */
  project?: boolean;
  /** Print what would be added without writing. */
  dryRun?: boolean;
  /** `source` stamped on every imported term. Default 'import'. */
  source?: string;
  /** Category applied to imported terms that do not carry one. */
  category?: string;
  /** Print the result as JSON. */
  json?: boolean;
  /**
   * Not a CLI flag: write a project file without registering it as trusted
   * (addTerm's `leaveUntrusted`), for MCP import_dictionary on a project file
   * the user has not trusted. The report then lists each term as imported,
   * not as merged, so nothing already in that file is read back out. With
   * `dryRun` the project file is not read at all: the report sets
   * `untrustedTarget` and leaves out each row's `created`, since telling new
   * from merged would be a read of the untrusted file's terms.
   */
  leaveUntrusted?: boolean;
}

export interface ImportedTermReport {
  canonical: string;
  aliases: string[];
  /**
   * true when the term did not exist in the target lexicon before. Absent
   * only in a `leaveUntrusted` dry run against an existing project file
   * (`ImportReport.untrustedTarget`), which is not read.
   */
  created?: boolean;
}

export interface ImportReport {
  format: ImportResult['format'];
  scope: TermScope;
  path?: string;
  dryRun: boolean;
  /**
   * A `leaveUntrusted` dry run whose project file exists: it is not trusted,
   * so its terms were not read and no row says new or merged.
   */
  untrustedTarget?: true;
  terms: ImportedTermReport[];
  skipped: ImportResult['skipped'];
  counts: { total: number; created: number; merged: number; skipped: number };
}

const SOURCES: readonly TermSource[] = TERM_SOURCES;

function parseSource(value: string | undefined): TermSource | undefined {
  if (value === undefined) return undefined;
  if (!(SOURCES as readonly string[]).includes(value)) {
    throw new CliRefusal(`unknown source "${value}" (expected one of: ${SOURCES.join(', ')})`, `pass one of ${SOURCES.join(', ')} to --source, or leave --source out`);
  }
  return value as TermSource;
}

function formatList(): string {
  return renderTable(
    IMPORT_FORMATS.map((f) => [f, IMPORT_FORMAT_INFO[f].description]),
    ['format', 'description'],
  );
}

export { MAX_IMPORT_BYTES };

function tooLarge(what: string, bytes?: number): CliRefusal {
  const size = bytes === undefined ? 'exceeds' : `is ${bytes} bytes, over`;
  return new CliRefusal(
    `${what} ${size} the ${MAX_IMPORT_BYTES} byte (${MAX_IMPORT_BYTES / (1024 * 1024)} MB) import limit`,
    'split the export into smaller valid files. Preview each part, for example: lexicon import ./terms-part-1.csv --dry-run',
  );
}

/** `import` reads one export file; a folder of them is the guided import's job. */
function importIsDirectory(resolved: string): CliRefusal {
  return new CliRefusal(
    `expected a file, got a directory: ${resolved}`,
    'pass the export file inside it (lexicon import <file>), or run lexicon import --guided to find the dictation apps on this machine',
  );
}

/** Read the file (or stdin) as bytes. Refuses inputs over MAX_IMPORT_BYTES before reading them whole. */
async function readInputBytes(file: string, cwd: string): Promise<{ bytes: Buffer; path?: string }> {
  if (file === '-') return { bytes: await readStdinBytes({ maxBytes: MAX_IMPORT_BYTES, tooLarge: () => tooLarge('stdin') }) };
  const resolved = path.resolve(cwd, file);
  try {
    const stat = await fs.stat(resolved);
    if (stat.isDirectory()) throw importIsDirectory(resolved);
    if (stat.size > MAX_IMPORT_BYTES) throw tooLarge(resolved, stat.size);
    return { bytes: await fs.readFile(resolved), path: resolved };
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ENOENT') {
      throw new CliRefusal(
        `file not found: ${resolved}`,
        'check the path (a relative one resolves against the current directory, or --cwd); to read the export from a pipe instead, pass - as the file: lexicon import -',
      );
    }
    if (code === 'EISDIR') throw importIsDirectory(resolved);
    throw err;
  }
}

/**
 * Read the input file, or stdin when `file` is `-`, and decode it by its
 * actual encoding. Decoding here rather than with `readFile(path, 'utf8')` is
 * what keeps a UTF-16 or Latin-1 file from reaching the parsers as mojibake:
 * a non-UTF-8 file is refused by its own name, before the lexicon is touched.
 */
async function defaultReadInput(file: string, cwd: string): Promise<string> {
  const { bytes, path: resolved } = await readInputBytes(file, cwd);
  return decodeImportBytes(bytes, resolved !== undefined ? { path: resolved } : { label: 'standard input' }).text;
}

export async function runImport(
  file: string,
  opts: ImportCliOptions,
  io: IO,
  readInput: (file: string, cwd: string) => Promise<string> = defaultReadInput,
): Promise<number> {
  const format = opts.format ?? 'auto';
  if (!isImportFormat(format)) {
    // Under --json stdout carries the failure too, as every other refusal here does.
    if (opts.json) printJsonError(io, `unknown import format "${format}"`, `pass one of: ${IMPORT_FORMATS.join(', ')} (or leave it out to detect the format)`);
    io.stderr(`lexicon: unknown import format "${safe(format)}"\n`);
    io.stderr(formatList());
    return 1;
  }
  const source = parseSource(opts.source);
  const category = parseCategory(opts.category, 'lexicon import <file>');
  const cwd = resolveCwd(opts);
  const scope: TermScope = opts.project ? 'project' : 'global';
  const dryRun = opts.dryRun ?? false;

  const content = await readInput(file, cwd);
  // defaultReadInput already refuses oversized files/stdin; check again here so
  // an injected reader (tests, embedding) cannot bypass the cap before parsing.
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_IMPORT_BYTES) throw tooLarge(file === '-' ? 'stdin' : file, bytes);
  const result = importLexicon(content, format as ImportFormat, {
    ...(source ? { source } : {}),
    ...(file !== '-' ? { filename: path.basename(file) } : {}),
  });
  if (category) {
    for (const term of result.terms) term.category ??= category;
  }

  const report: ImportReport = {
    format: result.format,
    scope,
    dryRun,
    terms: [],
    skipped: result.skipped,
    counts: { total: result.terms.length, created: 0, merged: 0, skipped: result.skipped.length },
  };

  if (dryRun) {
    // Preview against the target file so "new" vs "merge" is accurate without writing.
    const paths = resolvePaths({ cwd });
    // No project file yet: the real run creates one, so the preview names it.
    const target = scope === 'project' ? (paths.project ?? defaultProjectPath(cwd)) : paths.global;
    // An untrusted project file is not read, not even for one new-or-merged
    // bit per term (the MCP caller is a model, and those bits spell out
    // which of its names the file already holds).
    const blind = opts.leaveUntrusted === true && scope === 'project' && existsSync(target);
    const existing = blind ? undefined : (await readLexiconFile(target, scope)).lexicon;
    report.path = target;
    if (blind) report.untrustedTarget = true;
    for (const term of result.terms) {
      if (blind) {
        report.terms.push({ canonical: term.canonical, aliases: term.aliases });
        continue;
      }
      const created = !existing || findTerm(existing, term.canonical) === undefined;
      report.terms.push({ canonical: term.canonical, aliases: term.aliases, created });
    }
  } else {
    for (const term of result.terms) {
      let added: Awaited<ReturnType<typeof addTerm>>;
      try {
        added = await addTerm(term as Term, { scope, cwd, ...(opts.leaveUntrusted ? { leaveUntrusted: true } : {}) });
      } catch (err) {
        // Each term is its own write, so the ones before this one are already
        // in the file: say so, rather than leave addTerm's "Nothing was
        // written" (true of this term only) to read as true of the import.
        const done = report.terms.length;
        if (done === 0 || !isInputError(err)) throw err;
        const stopped = new InputError(
          `${errorMessage(err)} The import stopped there: ${plural(done, 'term')} before it imported, ${result.terms.length - done} from it on did not.`,
        );
        const step = nextStepOf(err);
        throw step === undefined ? stopped : Object.assign(stopped, { nextStep: step });
      }
      report.path ??= added.file.path;
      // A merge into an untrusted file returns that file's copy of the term.
      const shown = opts.leaveUntrusted && scope === 'project' ? { canonical: term.canonical, aliases: term.aliases } : added.term;
      report.terms.push({ canonical: shown.canonical, aliases: shown.aliases, created: added.created });
    }
  }
  report.counts.created = report.terms.filter((t) => t.created === true).length;
  report.counts.merged = report.terms.filter((t) => t.created === false).length;

  if (opts.json) {
    printJson(io, jsonOk(report));
  } else {
    printReport(report, io);
  }
  return 0;
}

function printReport(report: ImportReport, io: IO): void {
  const { counts } = report;
  if (report.terms.length > 0) {
    const rows = report.terms.map((t) => [
      t.canonical,
      t.aliases.length > 0 ? t.aliases.join(', ') : '(none)',
      t.created === undefined ? 'untrusted file' : t.created ? 'new' : 'merged',
    ]);
    io.stdout(renderTable(rows, ['canonical', 'aliases', 'status']));
  }
  const where = report.path ? ` into ${report.scope} lexicon ${safe(report.path)}` : '';
  const summary = `imported ${counts.total} terms (${counts.created} new, ${counts.merged} merged, ${counts.skipped} skipped)`;
  if (report.dryRun) {
    io.stdout(`dry run (${report.format}): would have ${summary}${where}\n`);
  } else if (counts.total === 0) {
    io.stdout(`nothing to import (${report.format}): ${summary}\n`);
    // Why, and what to try: a successful exit with no reason left the user
    // guessing whether the file, the format or the content was wrong.
    io.stderr(
      report.skipped.length > 0
        ? `lexicon: every entry was skipped (reasons below); fix those lines, or name the right format with --format <name> (see lexicon import --help)\n`
        : `lexicon: the file holds no ${report.format} terms (it is empty, or only a header row); check it is the dictionary export, or name the format with --format <name> (see lexicon import --help)\n`,
    );
  } else {
    io.stdout(`${summary}${where} [${report.format}]\n`);
  }
  for (const s of report.skipped) {
    io.stderr(`lexicon: skipped line ${s.line}: ${safe(s.reason)}\n`);
  }
}

/** Options that only `--guided` reads, by flag. */
const GUIDED_ONLY_FLAGS = [
  ['sources', '--sources'],
  ['limit', '--limit'],
  ['yes', '--yes'],
  ['previewId', '--preview-id'],
  ['accept', '--accept'],
  ['home', '--home'],
] as const;
/** Options that only a file import reads, by flag. */
const FILE_ONLY_FLAGS = [
  ['source', '--source'],
  ['category', '--category'],
  ['format', '--format'],
] as const;

/**
 * Why this `lexicon import` command line cannot run as given, or undefined.
 * The two modes share one command, and each ignored the other's options: a
 * file import with `--sources` or `--yes`, or `--guided` with `--category`,
 * ran as if they were not there. A format given both as the positional
 * argument and as `--format` with different values silently used the
 * positional one.
 */
export function importOptionConflict(formatArg: string | undefined, opts: ImportCliOptions & ImportGuidedOptions): string | undefined {
  if (formatArg !== undefined && opts.format !== undefined && formatArg !== opts.format) {
    return `the format is given twice ("${formatArg}" and --format "${opts.format}"); pass one of them`;
  }
  const given = (flags: readonly (readonly [keyof (ImportCliOptions & ImportGuidedOptions), string])[]): string[] =>
    flags.filter(([key]) => opts[key] !== undefined).map(([, flag]) => flag);
  if (opts.guided) {
    const stray = given(FILE_ONLY_FLAGS);
    if (formatArg !== undefined && !stray.includes('--format')) stray.push('the format argument');
    if (stray.length > 0) return `${stray.join(', ')} ${stray.length === 1 ? 'applies' : 'apply'} to a file import, not to --guided; drop ${stray.length === 1 ? 'it' : 'them'}`;
    return undefined;
  }
  const stray = given(GUIDED_ONLY_FLAGS);
  if (stray.length > 0) {
    return `${stray.join(', ')} ${stray.length === 1 ? 'applies' : 'apply'} only with --guided; add --guided, or drop ${stray.length === 1 ? 'it' : 'them'} to import a file`;
  }
  return undefined;
}

/** Commander action for `lexicon import`. Loaded only when that command runs. */
export async function runImportCli(
  program: { opts(): { cwd?: string } },
  io: IO,
  file: string | undefined,
  formatArg: string | undefined,
  opts: ImportCliOptions & ImportGuidedOptions,
): Promise<void> {
  const { cwd } = program.opts();
  const conflict = importOptionConflict(formatArg, opts);
  if (conflict !== undefined) {
    process.exitCode = refuse(io, opts.json, conflict, 'see the usage: lexicon import --help');
    return;
  }
  const merged: ImportCliOptions & ImportGuidedOptions = {
    ...opts,
    ...(formatArg !== undefined ? { format: formatArg } : {}),
    ...(cwd ? { cwd } : {}),
  };
  if (merged.guided) {
    if (file !== undefined) {
      process.exitCode = refuse(
        io, merged.json,
        '--guided takes no file argument because it gathers vocabulary from your sources',
        'start the wizard with lexicon import --guided, or drop --guided to import the file',
      );
      return;
    }
    const code = await runImportGuided(merged, io);
    if (code !== 0) process.exitCode = code;
    return;
  }
  if (file === undefined) {
    process.exitCode = refuse(
      io, merged.json,
      'import needs an input file or - to read from stdin',
      'preview your export with lexicon import ./terms.csv --dry-run (use your file path), or start with lexicon import --guided',
    );
    return;
  }
  const code = await runImport(file, merged, io);
  if (code !== 0) process.exitCode = code;
}
