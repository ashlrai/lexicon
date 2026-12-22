/**
 * Markdown: read back what `lexicon export claude-md` and `lexicon export
 * markdown` write, so a lexicon kept by hand in CLAUDE.md / AGENTS.md (or
 * pasted into a teammate's file) can come back in without retyping.
 *
 * Two shapes are recognised:
 *
 *   | Canonical | Sounds like / STT writes | Note |      (claude-md table)
 *   | --- | --- | --- |
 *   | Ashlr.AI | Ashler, Ashley AI | company (ASH-ler) |
 *
 *   - **Ashlr.AI** (company): Ashler, Ashley AI           (markdown bullets)
 *
 * Only tables whose header starts with a `Canonical` cell are read, so other
 * tables in the same file are left alone. When the file has a
 * `## Voice lexicon` heading, only that section is read, so the rest of a
 * CLAUDE.md (build commands, conventions, `- **Build**: ...` bullets) is
 * ignored. Anything that is not one of the two shapes is ignored rather than
 * reported; a row inside a lexicon table that cannot be a term is skipped with
 * its 1-based line number.
 */
import { CLAUDE_MD_HEADING } from '../exporters/claudeMd.js';
import { parseCategoryCell, rowFor } from './shared.js';
import type { RawImport } from './shared.js';
import type { TermCategory } from '../types.js';
import { stripBom } from '../../util/text.js';

const BULLET = /^[-*+]\s+\*\*(.+?)\*\*(?:\s+\(([^)]*)\))?\s*(?::\s*(.*))?$/;
const SEPARATOR_CELL = /^:?-{3,}:?$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;

/**
 * Split a markdown table row into trimmed cells, honouring `\|` escapes. A
 * row must start with `|` unless `bare` is set: GFM also allows a table
 * without its outer pipes (`Canonical | Sounds like`), which is how many
 * hand-kept CLAUDE.md tables are written, and that whole table was ignored.
 * A bare line is only read as a row where a table is known to be (see
 * `parseMarkdownImport`), so prose holding a `|` elsewhere is left alone.
 */
function splitTableRow(line: string, bare = false): string[] | undefined {
  const trimmed = line.trim();
  const text = trimmed.startsWith('|') ? trimmed : bare && /(?<!\\)\|/.test(trimmed) ? `|${trimmed}` : undefined;
  if (text === undefined) return undefined;
  const cells: string[] = [];
  let cell = '';
  for (let i = 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && text[i + 1] === '|') {
      cell += '|';
      i++;
    } else if (ch === '|') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += ch;
    }
  }
  // A row without a closing pipe still has a final cell.
  if (cell.trim()) cells.push(cell.trim());
  return cells;
}

/**
 * Split a `, `-separated alias list. An item that starts with `"` is read whole
 * up to its closing quote (`""` is a literal quote), so `"Ashlar, Inc"` stays
 * one alias; an unterminated quote falls back to plain comma splitting.
 */
function splitAliases(cell: string | undefined): string[] {
  const text = cell ?? '';
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] === '"') {
      let value = '';
      let j = i + 1;
      let closed = false;
      while (j < text.length) {
        if (text[j] === '"') {
          if (text[j + 1] === '"') {
            value += '"';
            j += 2;
            continue;
          }
          closed = true;
          j++;
          break;
        }
        value += text[j++];
      }
      if (closed) {
        const comma = text.indexOf(',', j);
        const end = comma === -1 ? text.length : comma;
        value += text.slice(j, end);
        if (value.trim()) out.push(value.trim());
        i = end + 1;
        continue;
      }
    }
    const comma = text.indexOf(',', i);
    const end = comma === -1 ? text.length : comma;
    const value = text.slice(i, end).trim();
    if (value) out.push(value);
    i = end + 1;
  }
  return out;
}

/**
 * The claude-md note cell is `category notes (phonetic)`, each part optional.
 * Take a leading category word and a trailing parenthesised hint; the rest is
 * the free-text note.
 */
function parseNoteCell(cell: string | undefined): {
  category?: TermCategory;
  phonetic?: string;
  notes?: string;
} {
  let rest = (cell ?? '').trim();
  const out: { category?: TermCategory; phonetic?: string; notes?: string } = {};
  const hint = /\(([^()]*)\)$/.exec(rest);
  if (hint) {
    out.phonetic = hint[1].trim() || undefined;
    rest = rest.slice(0, hint.index).trim();
  }
  const [first, ...more] = rest.split(/\s+/);
  const category = parseCategoryCell(first);
  if (category) {
    out.category = category;
    rest = more.join(' ');
  }
  if (rest.trim()) out.notes = rest.trim();
  return out;
}

/** Restrict to the `## Voice lexicon` section when the file has one. */
function sectionLines(lines: readonly string[]): { start: number; end: number } {
  const heading = CLAUDE_MD_HEADING.replace(/^#+\s*/, '').toLowerCase();
  for (let i = 0; i < lines.length; i++) {
    const m = HEADING.exec(lines[i].trim());
    if (!m || m[2].toLowerCase() !== heading) continue;
    const level = m[1].length;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      const next = HEADING.exec(lines[j].trim());
      if (next && next[1].length <= level) {
        end = j;
        break;
      }
    }
    return { start: i + 1, end };
  }
  return { start: 0, end: lines.length };
}

function isLexiconTableHeader(cells: readonly string[] | undefined): boolean {
  return !!cells && cells.length >= 2 && unwrapInline(cells[0]).toLowerCase() === 'canonical';
}

function isSeparatorRow(cells: readonly string[] | undefined): boolean {
  return !!cells && cells.length > 0 && cells.every((c) => SEPARATOR_CELL.test(c));
}

/**
 * Whether `lines[i]` opens a lexicon table: a `Canonical` header row, written
 * with its outer pipes, or without them and followed by a separator row (the
 * separator is what makes a bare `Canonical | ...` line a table in GFM).
 */
function opensLexiconTable(lines: readonly string[], i: number): boolean {
  const text = lines[i].trim();
  if (text.startsWith('|')) return isLexiconTableHeader(splitTableRow(text));
  return isLexiconTableHeader(splitTableRow(text, true)) && i + 1 < lines.length && isSeparatorRow(splitTableRow(lines[i + 1], true));
}

/**
 * Bold or code a hand-written cell puts around a name. Not `_` or a single
 * `*`: `__init__` and `_id_` are identifiers people keep as canonicals.
 */
const INLINE_WRAP = /^(\*\*|`)(?=\S)(.+?)(?<=\S)\1$/;

/**
 * `cell` without one wrapping pair of `**` or backticks:
 * `| **Ashlr.AI** | ... |` (bold to make the name stand out) imported the
 * canonical as "**Ashlr.AI**", asterisks and all, and the matcher then wrote
 * them into every transcript. Only a pair around the whole cell is removed,
 * so `a**b**` keeps its characters.
 */
function unwrapInline(cell: string): string {
  const m = INLINE_WRAP.exec(cell.trim());
  // `**A** and **B**` is two bold runs, not one wrapped name.
  return m && !m[2].includes(m[1]) ? m[2].trim() : cell.trim();
}

export function looksLikeMarkdown(content: string): boolean {
  const lines = stripBom(content).split(/\r?\n/);
  const heading = CLAUDE_MD_HEADING.toLowerCase();
  if (lines.some((l) => l.trim().toLowerCase() === heading)) return true;
  if (lines.some((_, i) => opensLexiconTable(lines, i))) return true;
  // A bare `lexicon export markdown`: every non-blank line is a bold bullet.
  const nonBlank = lines.map((l) => l.trim()).filter(Boolean);
  return nonBlank.length > 0 && nonBlank.every((l) => BULLET.test(l));
}

export function parseMarkdownImport(content: string): RawImport {
  const out: RawImport = { rows: [], skipped: [] };
  const lines = stripBom(content).split(/\r?\n/);
  const { start, end } = sectionLines(lines);
  let inTable = false;

  for (let i = start; i < end; i++) {
    const lineNo = i + 1;
    const text = lines[i].trim();
    if (opensLexiconTable(lines, i)) {
      inTable = true;
      continue;
    }
    // A blank line ends a table; inside one a row may leave out its outer pipes.
    const cells = text === '' ? undefined : splitTableRow(text, inTable);

    if (cells) {
      if (!inTable) continue; // some other table
      if (isSeparatorRow(cells)) continue;
      if (cells.length < 2) {
        out.skipped.push({ line: lineNo, reason: 'table row needs a canonical and an aliases cell' });
        continue;
      }
      const { row, skip } = rowFor(lineNo, unwrapInline(cells[0]), splitAliases(cells[1]).map(unwrapInline), parseNoteCell(cells[2]));
      if (row) out.rows.push(row);
      if (skip) out.skipped.push(skip);
      continue;
    }
    inTable = false;

    const bullet = BULLET.exec(text);
    if (!bullet) continue;
    // `(brand)` is a category; any other parenthetical is kept as a note
    // rather than dropping a hand-written term.
    const category = parseCategoryCell(bullet[2]);
    const extra = category ? { category } : bullet[2]?.trim() ? { notes: bullet[2] } : {};
    const { row, skip } = rowFor(lineNo, bullet[1], splitAliases(bullet[3]), extra);
    if (row) out.rows.push(row);
    if (skip) out.skipped.push(skip);
  }
  return out;
}
