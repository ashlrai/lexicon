/**
 * Import an existing dictionary (Wispr Flow, Superwhisper, macOS Text
 * Replacement, espanso, markdown, plain text, CSV, or our own lexicon file) into Term
 * objects. Pure: no IO. The CLI (`lexicon import`) reads the file and writes
 * the terms with addTerm.
 */
import { IMPORT_FORMATS } from '../caps.js';
import { parse as parseYaml } from 'yaml';
import { guardYamlImport } from './yaml-guard.js';
import type { Term, TermSource } from '../types.js';
import { REPLACEMENT_CHAR } from './encoding.js';
import { parseCsvImport, isLexiconCsvHeader } from './csv.js';
import { parseCsv } from './csv-parse.js';
import { looksLikeEspanso, parseEspansoImport } from './espanso.js';
import { looksLikeLexiconJson, parseJsonImport } from './json.js';
import { looksLikePlist, parseMacosImport } from './macos.js';
import { looksLikeMarkdown, parseMarkdownImport } from './markdown.js';
import type { ImportRow, ImportSkip, RawImport } from './shared.js';
import { looksLikeSuperwhisper, parseSuperwhisperImport } from './superwhisper.js';
import { parseTextImport } from './text.js';
import { isWisprHeader, parseWisprImport } from './wispr.js';
import { stripBom } from '../../util/text.js';
import { actionableError, errorMessage } from '../../util/errors.js';
import { commandLine } from '../../util/shell.js';

export {
  parseCsvImport,
  parseEspansoImport,
  parseJsonImport,
  parseMacosImport,
  parseMarkdownImport,
  parseSuperwhisperImport,
  parseTextImport,
  parseWisprImport,
};
export {
  REPLACEMENT_CHAR,
  decodeImportBytes,
  detectImportEncoding,
  importEncodingError,
} from './encoding.js';
export type { DecodedImport, ImportEncoding, ImportSource, UnsupportedImportEncoding } from './encoding.js';
export type { ImportRow, ImportSkip, RawImport };

export type ImportFormat =
  | 'wispr'
  | 'superwhisper'
  | 'macos'
  | 'csv'
  | 'espanso'
  | 'markdown'
  | 'text'
  | 'json'
  | 'auto';

export type ConcreteImportFormat = Exclude<ImportFormat, 'auto'>;

export { IMPORT_FORMATS };

export const IMPORT_FORMAT_INFO: Record<ImportFormat, { description: string }> = {
  'auto': { description: 'Detect the format from the content (default)' },
  'wispr': { description: 'Wispr Flow dictionary CSV (word,replacement)' },
  'superwhisper': { description: 'Superwhisper replacements JSON [{ original, replacement }]' },
  'macos': { description: 'macOS Text Replacement plist (phrase = canonical, shortcut = alias)' },
  'espanso': { description: 'espanso match YAML (trigger = alias, replace = canonical)' },
  'markdown': { description: 'Markdown: the `## Voice lexicon` table (lexicon export claude-md) or `- **Canonical** (category): aliases` bullets' },
  'text': { description: 'Plain text, one term per line: "Canonical: alias1, alias2" or "Canonical = alias1 | alias2"' },
  'csv': { description: 'Generic CSV with a canonical,alias,category,phonetic header' },
  'json': { description: 'A lexicon JSON/YAML file (what `lexicon export json` writes)' },
};

export function isImportFormat(value: string): value is ImportFormat {
  return IMPORT_FORMATS.some((f) => f === value);
}

export interface ImportResult {
  terms: Term[];
  /** The format actually used (resolved when `auto` was requested). */
  format: ConcreteImportFormat;
  /** Rows that produced no term, with a 1-based line (or entry index) and why. */
  skipped: { line: number; reason: string }[];
}

export interface ImportOptions {
  /** `source` stamped on every imported term. Default 'import'. */
  source?: TermSource;
  /** Original file name; its extension breaks ties during auto-detection. */
  filename?: string;
}

const PARSERS: Record<ConcreteImportFormat, (content: string) => RawImport> = {
  wispr: parseWisprImport,
  superwhisper: parseSuperwhisperImport,
  macos: parseMacosImport,
  csv: parseCsvImport,
  espanso: parseEspansoImport,
  markdown: parseMarkdownImport,
  text: parseTextImport,
  json: parseJsonImport,
};

/**
 * Guess the format from the content. Order matters: structured formats with
 * unambiguous markers first, plain text last.
 */
export function detectImportFormat(content: string, filename?: string): ConcreteImportFormat {
  const text = stripBom(content);
  const trimmed = text.trimStart();
  if (looksLikePlist(trimmed)) return 'macos';

  let jsonError: string | undefined;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      jsonError = errorMessage(err);
      // A YAML flow mapping (`{version: 1, terms: [...]}`) is a lexicon file too.
      try {
        guardYamlImport(trimmed);
        const yaml: unknown = parseYaml(trimmed, { prettyErrors: false });
        if (looksLikeLexiconJson(yaml)) return 'json';
      } catch {
        // fall through to the JSON error below
      }
    }
    if (parsed !== undefined) {
      if (looksLikeSuperwhisper(parsed)) return 'superwhisper';
      if (looksLikeLexiconJson(parsed)) return 'json';
      throw actionableError(
        'could not detect the import format: the JSON is neither a Superwhisper replacements list nor a lexicon file',
        `name the format with --format, for example: ${previewWithFormat(filename, 'superwhisper')} (formats: ${IMPORT_FORMATS.filter((f) => f !== 'auto').join(', ')})`,
      );
    }
  }

  if (looksLikeEspanso(text)) return 'espanso';
  if (/^(version|terms)\s*:/m.test(text) && /^terms\s*:/m.test(text)) return 'json';

  // Loose sniffing, so after every format with an unambiguous marker.
  if (looksLikeMarkdown(text)) return 'markdown';

  // Only the header row matters here, so only the first line is parsed: a
  // quote left open further down is the parser's to report once the format is
  // known, and a first line that opens with an unbalanced quote is no header.
  let firstLine: string[] | undefined;
  try {
    firstLine = parseCsv(text.split(/\r\n|\r|\n/, 1)[0])[0]?.fields;
  } catch {
    firstLine = undefined;
  }
  if (firstLine) {
    if (isWisprHeader(firstLine)) return 'wispr';
    if (isLexiconCsvHeader(firstLine)) return 'csv';
  }

  const ext = filename ? filename.toLowerCase().replace(/^.*\./, '') : '';
  if (ext === 'plist') return 'macos';
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (ext === 'csv') return 'wispr';
  if (ext === 'yml' || ext === 'yaml') return 'espanso';
  if (jsonError !== undefined && ext !== 'txt') {
    // Falling back to plain text here would import every line of a malformed
    // JSON export (a trailing comma, a truncated download) as a term.
    throw actionableError(
      `could not detect the import format: the content starts like JSON but does not parse (${jsonError})`,
      `fix the JSON at that position in an editor, or, if it is not JSON, name the format: ${previewWithFormat(filename, 'text')}`,
    );
  }
  return 'text';
}

/** `lexicon import <file> --format <format> --dry-run`, the preview that names a format. */
function previewWithFormat(filename: string | undefined, format: string): string {
  if (!filename) return `lexicon import <file> --format ${format} --dry-run`;
  return commandLine(['lexicon', 'import', filename, '--format', format, '--dry-run']);
}

export function importLexicon(content: string, format: ImportFormat, opts: ImportOptions = {}): ImportResult {
  if (!isImportFormat(format)) {
    throw actionableError(
      `Unknown import format "${String(format)}". Known: ${IMPORT_FORMATS.join(', ')}`,
      'pass one of the known formats with --format, or --format auto to detect it from the file, e.g. lexicon import <file> --format auto --dry-run',
    );
  }
  const resolved: ConcreteImportFormat = format === 'auto' ? detectImportFormat(content, opts.filename) : format;
  const raw = PARSERS[resolved](content);
  const { terms, skipped } = mergeRows(raw.rows, opts.source);
  assertNoLostCharacters(terms, opts.filename);
  return { terms, format: resolved, skipped: [...raw.skipped, ...skipped].sort((a, b) => a.line - b.line) };
}

/**
 * The backstop for callers that hand us a string instead of bytes (the MCP
 * `import_dictionary` tool with `content`, an embedder with its own reader):
 * `decodeImportBytes` cannot run for them, and a term carrying U+FFFD means
 * the original spelling was already lost upstream. Refusing is the only
 * honest option left. Storing it would make the lexicon assert, permanently,
 * that a name is spelled with a replacement character.
 */
function assertNoLostCharacters(terms: readonly Term[], filename?: string): void {
  for (const term of terms) {
    const lost = [term.canonical, ...term.aliases].find((s) => s.includes(REPLACEMENT_CHAR));
    if (lost === undefined) continue;
    const where = filename ? `the imported file ${filename}` : 'the imported text';
    // Quote enough to find the spot, not the whole term: a binary that slipped
    // through decoded as one multi-kilobyte "term" of garbage.
    const shown = lost.length > 40 ? `${lost.slice(0, 40)}…` : lost;
    throw actionableError(
      `${where} was not UTF-8: "${shown}" contains the replacement character "${REPLACEMENT_CHAR}", ` +
        'so the original spelling is already lost and importing it would record the wrong spelling.',
      'save the source as UTF-8 (in most editors: Save As, encoding UTF-8; or iconv -f <encoding> -t UTF-8 <file> > fixed.txt), then run the import again',
    );
  }
}

/**
 * Collapse rows into one Term per canonical (case-insensitive; the first
 * spelling seen wins). Aliases are unioned, deduped case-insensitively, and
 * an alias equal to the canonical is dropped. Optional fields keep the first
 * non-empty value.
 */
export function mergeRows(rows: readonly ImportRow[], source?: TermSource): { terms: Term[]; skipped: ImportSkip[] } {
  const byKey = new Map<string, Term>();
  const skipped: ImportSkip[] = [];
  for (const { line, term } of rows) {
    const canonical = term.canonical.trim();
    if (!canonical) {
      skipped.push({ line, reason: 'empty canonical' });
      continue;
    }
    const key = canonical.toLowerCase();
    let target = byKey.get(key);
    if (!target) {
      target = { canonical, aliases: [], source: source ?? term.source ?? 'import' };
      byKey.set(key, target);
    }
    const seen = new Set(target.aliases.map((a) => a.toLowerCase()));
    for (const alias of term.aliases) {
      const a = alias.trim();
      const k = a.toLowerCase();
      if (!a || k === key || seen.has(k)) continue;
      seen.add(k);
      target.aliases.push(a);
    }
    if (term.phonetic && !target.phonetic) target.phonetic = term.phonetic;
    if (term.category && !target.category) target.category = term.category;
    if (term.notes && !target.notes) target.notes = term.notes;
    if (term.caseSensitive !== undefined && target.caseSensitive === undefined) target.caseSensitive = term.caseSensitive;
    if (term.never?.length) {
      const have = new Set((target.never ?? []).map((n) => n.toLowerCase()));
      target.never = [...(target.never ?? []), ...term.never.filter((n) => !have.has(n.toLowerCase()))];
    }
    if (term.context?.length) {
      const have = new Set((target.context ?? []).map((n) => n.toLowerCase()));
      target.context = [...(target.context ?? []), ...term.context.filter((n) => !have.has(n.toLowerCase()))];
    }
  }
  return { terms: [...byKey.values()], skipped };
}
