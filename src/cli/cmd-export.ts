/**
 * `lexicon export`: the term list as an import for another tool (a spell
 * checker, an STT engine's custom vocabulary, a prompt's term list). Loaded
 * lazily by commands.js's runExport wrapper, so the 16 exporters and the
 * formats table they carry are compiled only when an export runs.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
// Leaf imports, not the core barrel: the barrel's side-effecting modules
// (the matcher and its stoplist, learn, harvest, registry, packs, demo,
// import preview) would all load for an export that needs none of them.
import { EXPORT_ALIAS_ROW_FORMATS, EXPORT_MAX_LIMIT } from '../core/caps.js';
import { EXPORT_FORMATS } from '../core/types.js';
import type { ExportFormat, ExportOptions, LoadedLexicon, TermCategory } from '../core/types.js';
import { EXPORT_FORMAT_INFO, exportLexiconWithNotes, resolveExportFormat, selectExportTerms, suggestExportFormat } from '../core/exporters/index.js';
import { emptyExportNote, emptyExportReason } from '../core/notes.js';
import { loadLexicon } from '../core/store.js';
import {
  ensureNewline,
  jsonOk,
  line,
  parseCategory,
  parseIntOption,
  plural,
  refuse,
  renderTable,
  resolveCwd,
  safe,
  safeMessage,
  skippedProjectJson,
  warnSkippedProject,
} from './io.js';
import type { CommonOptions, IO } from './io.js';
import { writeFileAtomic } from '../util/atomic.js';
import { canonicalPathDeep } from '../util/repo-path.js';

export interface ExportCliOptions extends CommonOptions {
  out?: string;
  category?: string[];
  limit?: string | number;
  /**
   * Print a JSON document instead of the bare export: `{ ok: true, format,
   * terms, bytes, path }` after writing `--out`, `{ ok: true, format, terms,
   * bytes, content }` (the export as a string) without it, and `{ ok: true,
   * formats }` when no format is given. A format that writes one row per
   * alias (EXPORT_ALIAS_ROW_FORMATS) adds `rows`, the rows it wrote: a term
   * without an alias is in `terms` but writes none. `dropped` (only when
   * there is something in it) holds one sentence per kind of entry the
   * format left out to fit its target (`exportLexiconWithNotes`); without
   * `--json` the same sentences go to stderr.
   */
  json?: boolean;
  /** With --out: report what would be written (format, terms, bytes, path); the file is not touched. */
  dryRun?: boolean;
}

/** One row of `lexicon export --json` with no format: what `lexicon export` lists. */
export interface ExportFormatJson {
  name: ExportFormat;
  description: string;
  ext: string;
}

function formatList(): string {
  const rows = EXPORT_FORMATS.map((f) => [f, EXPORT_FORMAT_INFO[f].description, `.${EXPORT_FORMAT_INFO[f].ext}`]);
  return `available formats:\n${renderTable(rows)}`;
}

function formatListJson(): ExportFormatJson[] {
  return EXPORT_FORMATS.map((f) => ({ name: f, description: EXPORT_FORMAT_INFO[f].description, ext: EXPORT_FORMAT_INFO[f].ext }));
}

/** The nextStep of an export that named no format, or one that does not exist. */
function exportFormatNextStep(): string {
  return `run: lexicon export <format>, with one of: ${EXPORT_FORMATS.join(', ')} (lexicon export with no format describes each)`;
}

export async function runExport(requested: string | undefined, opts: ExportCliOptions, io: IO): Promise<number> {
  const json = opts.json === true;
  if (requested === undefined) {
    // `lexicon export --out lex.md` (format forgotten) printed the format list
    // and exited 0, so a script believed the file was written.
    const given = [
      ...(opts.out !== undefined ? ['--out'] : []),
      ...(opts.category !== undefined && opts.category.length > 0 ? ['--category'] : []),
      ...(opts.limit !== undefined ? ['--limit'] : []),
    ];
    if (given.length > 0) {
      const error = `${given.join(', ')} ${given.length === 1 ? 'needs' : 'need'} a format; nothing was exported`;
      if (json) return refuse(io, true, error, exportFormatNextStep());
      const code = refuse(io, false, error, 'run: lexicon export <format> (formats below)');
      io.stderr(formatList());
      return code;
    }
    if (json) {
      line(io, JSON.stringify(jsonOk({ formats: formatListJson() })));
      return 0;
    }
    line(io, 'usage: lexicon export <format> [--out <file>] [--category <c...>] [--limit <n>] [--json]');
    io.stdout(formatList());
    return 0;
  }
  const format = resolveExportFormat(requested);
  if (format === undefined) {
    const error = `unknown export format "${requested}"`;
    const meant = suggestExportFormat(requested);
    // --json named every format but not the near miss the text output offers.
    if (json) return refuse(io, true, error, meant === undefined ? exportFormatNextStep() : `did you mean ${meant}? run: lexicon export ${meant} --json`);
    io.stderr(`lexicon: unknown export format "${safe(requested)}"\n`);
    if (meant !== undefined) io.stderr(`Did you mean ${meant}? Run: lexicon export ${meant}\n`);
    io.stderr(formatList());
    return 1;
  }

  const exportOpts: ExportOptions = {};
  if (opts.category && opts.category.length > 0) {
    // Space- or comma-separated, as GET /export/:format?category=brand,person
    // takes them: `--category brand,person` was refused as one unknown
    // category. A blank piece of a comma list is skipped, as the API skips it.
    const categories: TermCategory[] = [];
    for (const value of opts.category) {
      const pieces = value.includes(',') ? value.split(',').filter((v) => v.trim() !== '') : [value];
      for (const piece of pieces) {
        const category = parseCategory(piece, `lexicon export ${format}`);
        if (category && !categories.includes(category)) categories.push(category);
      }
    }
    exportOpts.categories = categories;
  }
  const limit = parseIntOption(opts.limit, '--limit', EXPORT_MAX_LIMIT);
  if (limit !== undefined) exportOpts.limit = limit;

  const cwd = resolveCwd(opts);
  const loaded = await loadLexicon({ cwd, parseSkipped: false });
  // stderr only: stdout (or --out) is the export, and it leaves the skipped file out.
  warnSkippedProject(loaded, io);
  const { merged } = loaded;
  const exported = exportLexiconWithNotes(merged, format, exportOpts);
  const text = ensureNewline(exported.text);
  // What the format left out to stay within its target's limits: stderr
  // only (stdout or --out is the export itself), and `dropped` under --json.
  if (!json) for (const n of exported.notes) io.stderr(`lexicon: ${format} export ${safeMessage(n)}\n`);
  const dropped = exported.notes.length > 0 ? { dropped: exported.notes } : {};
  // The terms actually exported: the same category filter and cap exportLexicon applies.
  const selected = selectExportTerms(merged, exportOpts, format);
  // A name-list format reports the names it wrote: the selected count also
  // held the names its prompt-token window or default cap left out.
  const terms = exported.names ?? selected.length;
  // An alias-row format writes one row per non-blank alias (aliasPairs), so a
  // term without one writes nothing: "wrote csv export (2 terms)" counted it.
  const aliasRows = EXPORT_ALIAS_ROW_FORMATS.includes(format)
    ? // One row per distinct alias in NFC, as aliasPairs writes them.
      selected.map((t) => new Set(t.aliases.map((a) => a.trim().normalize('NFC')).filter((a) => a !== '')).size)
    : undefined;
  // The rows the exporter wrote: fewer than the aliases when it left some out (a formula cell, a shared trigger).
  const rows = aliasRows !== undefined ? (exported.rows ?? aliasRows.reduce((sum, n) => sum + n, 0)) : undefined;
  const bytes = Buffer.byteLength(text, 'utf8');
  // An empty export read as a complete one: no word on stderr or under --json,
  // where MCP export_lexicon says why in a note. stderr only, as above.
  const reason = emptyExportReason(loaded, format, exportOpts);
  const empty = reason && emptyExportNote(reason, { format, filter: `--category ${(exportOpts.categories ?? []).join(' ')}` });
  if (empty) io.stderr(`lexicon: ${safe(empty.charAt(0).toLowerCase() + empty.slice(1))}\n`);
  const skipped = skippedProjectJson(loaded, 'Its terms are not in the export.');
  const notes = { ...skipped, ...(empty || skipped.note ? { note: [empty, skipped.note].filter(Boolean).join(' ') } : {}) };

  const rowsField = rows !== undefined ? { rows } : {};

  if (opts.out) {
    const outPath = path.resolve(cwd, opts.out);
    const problem = await exportTargetProblem(outPath, loaded);
    if (problem) return refuse(io, json, problem, 'name another file with --out, or leave --out off to print the export');
    if (!opts.dryRun) {
      // Through a temp file and a rename: an export cut short (a full disk, a
      // killed process) left a truncated file where the last good export was.
      await writeFileAtomic(outPath, text);
    }
    if (json) {
      line(io, JSON.stringify(jsonOk({ format, terms, ...rowsField, bytes, path: outPath, ...(opts.dryRun ? { dryRun: true } : {}), ...dropped, ...notes })));
    } else {
      let counted = plural(terms, 'term');
      if (aliasRows !== undefined && rows !== undefined) {
        const without = aliasRows.filter((n) => n === 0).length;
        counted = `${plural(rows, 'row')} from ${plural(terms - without, 'term')}`;
        if (without > 0) counted += `; ${plural(without, 'term')} without an alias wrote no row`;
      }
      line(io, opts.dryRun ? `would write ${format} export (${counted}, ${plural(bytes, 'byte')}) to ${safeMessage(outPath)}` : `wrote ${format} export (${counted}) to ${safeMessage(outPath)}`);
    }
  } else if (json) {
    line(io, JSON.stringify(jsonOk({ format, terms, ...rowsField, bytes, content: text, ...dropped, ...notes })));
  } else {
    io.stdout(text);
  }
  return 0;
}

/** `p` resolved through links when it exists, case-folded where the filesystem usually ignores case. */
async function samePathKey(p: string): Promise<string> {
  // The deep walk, not plain canonicalPath: an --out reaching a lexicon path
  // that does not exist yet through a symlinked directory (`link/lexicon.yaml`,
  // `link` -> its directory) still compares equal. The path as given missed it.
  const real = await canonicalPathDeep(p);
  return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase().normalize('NFC') : real;
}

/**
 * Why `lexicon export --out <outPath>` must not write there, or undefined. A
 * directory failed with a bare EISDIR, and the lexicon file the export was
 * read from (`--out ~/.config/lexicon/lexicon.yaml`, a slip of the shell
 * history) was overwritten with the export, losing every term.
 */
async function exportTargetProblem(outPath: string, loaded: LoadedLexicon): Promise<string | undefined> {
  try {
    if ((await fs.stat(outPath)).isDirectory()) return `--out ${outPath} is a directory, so nothing was exported`;
  } catch {
    // Nothing there: the export creates it.
  }
  const target = await samePathKey(outPath);
  for (const file of [loaded.global, loaded.project, loaded.skippedProject]) {
    if (file && (await samePathKey(file.path)) === target) {
      return `--out ${outPath} is the ${file.scope} lexicon file the export reads, so nothing was written (it would replace your terms with the export)`;
    }
  }
  return undefined;
}
