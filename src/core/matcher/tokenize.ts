/**
 * Splitting input into the tokens the matcher slides its windows over, and
 * working out which character ranges to leave alone: code fences, inline
 * code, HTML `<code>`/`<pre>` elements, URLs, emails and file paths are never
 * rewritten.
 */
import { foldLower } from './text.js';
import { lineEnd } from '../../util/text.js';

export interface Token {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** Token with a trailing possessive ('s / ’s) removed. Same as text when none. */
  readonly base: string;
  readonly baseEnd: number;
  /** `text` / `base` with diacritics folded and lowercased. */
  readonly textLower: string;
  readonly baseLower: string;
  /** True when this token sits inside a code span / URL / email / path. */
  readonly skipped: boolean;
  /** True when the gap between this token and the next is whitespace only. */
  readonly joinsNext: boolean;
}

/**
 * A combining mark (`\p{M}`) continues the word it sits on. Without it a
 * decomposed accent ended the token: `Cafe` plus U+0301, the form macOS file
 * names and some keyboards write, matched the alias `cafe` on its first four
 * letters and came out as `Café` with a second accent on top.
 */
const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}\p{M}'’.\-]*/gu;
/** Characters trimmed off a token's end (trimTrailingPunct). */
const TRAILING_PUNCT = new Set(['.', "'", '’', '-']);
/** A trailing possessive ('s / ’s): the matcher and the suggester both strip it before comparing. */
export const POSSESSIVE_RE = /['’][sS]$/u;

/**
 * Every raw TOKEN_RE match over `text` (before punctuation trimming), for the
 * tokenizers that build on it: this module's `tokenize` and the suggester's
 * lighter one in `suggestTerms.ts`. `matchAll` iterates a clone, so resetting
 * `lastIndex` here is enough: no caller's scan can disturb another's.
 */
export function rawTokenMatches(text: string): IterableIterator<RegExpExecArray> {
  TOKEN_RE.lastIndex = 0;
  // A global regex makes matchAll yield exec results (`index` always set).
  return text.matchAll(TOKEN_RE) as IterableIterator<RegExpExecArray>;
}

export interface Range {
  readonly start: number;
  readonly end: number;
}

const FENCE_RE = /```[\s\S]*?(?:```|$)/g;
/**
 * The other fenced code block: a line opening with `~~~` (up to three spaces of
 * indent, as CommonMark allows) runs to a line opening with `~~~`, or to the
 * end when it never closes, as an unclosed backtick fence does. Held to the
 * start of a line, unlike the backtick fence, because a tilde run inside a
 * sentence is prose ("about ~~~ here"), not code.
 */
const TILDE_FENCE_RE = /(?:^|\n) {0,3}~~~[\s\S]*?(?:\n {0,3}~~~|$)/g;
const URL_RE = /\b(?:https?|ftp):\/\/\S+/gi;
const WWW_RE = /\bwww\.\S+/gi;
/**
 * The domain half of an email, matched sticky at each `@` (see emailRanges).
 * The whole address used to be one regex, `[\w.+-]+@[\w-]+(?:\.[\w-]+)+`,
 * which retries its local part from every position of a long `[\w.+-]` run
 * that holds no `@`: 100 000 characters without a space took about 6 s before
 * a single token was matched, out of reach of every time budget.
 */
const EMAIL_DOMAIN_RE = /@[\w-]+(?:\.[\w-]+)+/y;
const EMAIL_LOCAL_CHAR_RE = /[\w.+-]/;
/**
 * A file path or a `scope/name` slug: a token containing `/` with no spaces,
 * starting at a word boundary (`src/core/matcher.ts`, `~/ashlr`, `@ashlr/lexicon`,
 * `ashlrai/lexicon`, `github.com/ashlrai/lexicon`). No file extension is
 * required: a repo or package slug is a typed identifier just as a path is.
 * `and/or` also qualifies, harmlessly; a slash with spaces around it does not.
 */
const PATH_RE = /(?:^|(?<=\s|[("'\[]))(?:~|\.{1,2}|@)?[\w.~-]*(?:\/[\w.\-]+)+/g;

/**
 * Markdown's other code block: a run of lines indented four columns past
 * whatever contains them. Nothing else here matches it, so a bug report that
 * pasted its repro as an indented block had the repro corrected out of
 * existence.
 *
 * Deliberately narrower than CommonMark, because the two ways of being wrong
 * are not equally bad. Skipping too little leaves a correction somewhere it was
 * not wanted, and you can see it. Skipping too much silently stops correcting
 * ordinary prose, and you cannot. So a run is a code block only when
 *   - a blank line comes directly above it, since four spaces in the middle of
 *     a paragraph is a wrapped line, not code;
 *   - a non-blank line comes above that one. Text that simply begins indented
 *     is prose. CommonMark would call the whole of it code, which is right for
 *     a document and wrong for what this actually reads: a clipboard paste, a
 *     dictated transcript, a prompt;
 *   - the run is indented four columns past its container, where the container
 *     is the block quote it sits in and the list item it hangs under. A list
 *     item's indented continuation and a nested bullet are list content and
 *     stay ordinary text, while the repro under "1. Run this:" or "> Run this:"
 *     is code, which is the shape a bug report's repro usually has;
 *   - at least one of its lines is not itself a list item or a table row, since
 *     a run of nothing but bullets is a list someone indented. The run decides
 *     this together: judging it by its opening line alone meant one
 *     bullet-looking first line (a pasted diff, a shell flag, numbered output)
 *     left every line under it exposed, and made the answer depend on the order
 *     the lines happened to be in.
 * It runs to the first non-blank line indented less than that; a blank line
 * inside it does not end it.
 *
 * Not covered, and still corrected: a run hanging under a table row, and one
 * whose quote depth differs from the line above it.
 */
const INDENT_UNIT = 4;
/** Leading `>` markers: everything after them is inside a block quote. */
const QUOTE_PREFIX_RE = /^ {0,3}(?:>[ \t]?)+/;
/**
 * A list item marker and the space after it. Bullets and numbers, plus the
 * lettered and roman markers an outline uses (`a)`, `i.`, `iv)`), because a
 * continuation indented under one of those is list content just as much as a
 * continuation under `1.` is.
 */
const LIST_MARKER_RE = /^(?:[-*+]|(?:\d{1,9}|[A-Za-z]|[ivxlcdm]{2,}|[IVXLCDM]{2,})[.)])(?:[ \t]+|$)/;

interface LineInfo {
  readonly start: number;
  readonly end: number;
  readonly blank: boolean;
  readonly quoteDepth: number;
  /** Columns of indent after the block quote prefix; a tab advances to the next multiple of four. */
  readonly indent: number;
  /** Columns this line's list marker indents its own content by, 0 when it opens no item. */
  readonly listWidth: number;
  readonly tableRow: boolean;
}

function indentWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    if (ch === ' ') w++;
    else if (ch === '\t') w += INDENT_UNIT - (w % INDENT_UNIT);
    else break;
  }
  return w;
}

function listMarkerWidth(content: string): number {
  const m = LIST_MARKER_RE.exec(content);
  if (!m) return 0;
  // A marker alone on its line ("-") still indents the item's content by one.
  return /[ \t]$/.test(m[0]) ? m[0].length : m[0].length + 1;
}

function scanLine(raw: string, start: number): LineInfo {
  const prefix = QUOTE_PREFIX_RE.exec(raw)?.[0] ?? '';
  const body = raw.slice(prefix.length);
  const content = body.replace(/^[ \t]+/, '');
  return {
    start,
    end: start + raw.length,
    blank: content.trim().length === 0,
    quoteDepth: prefix.split('>').length - 1,
    indent: indentWidth(body),
    listWidth: listMarkerWidth(content),
    tableRow: content.startsWith('|'),
  };
}

export function indentedCodeRanges(text: string): Range[] {
  const lines: LineInfo[] = [];
  let at = 0;
  for (const raw of text.split('\n')) {
    lines.push(scanLine(raw, at));
    at += raw.length + 1;
  }

  const out: Range[] = [];
  /** Nearest non-blank line above the one being looked at. */
  let above: LineInfo | undefined;
  let prevBlank = true;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.blank) {
      prevBlank = true;
      i++;
      continue;
    }
    // Columns the line above indents its content to; undefined when nothing
    // above it can hold a code block at all.
    const container =
      prevBlank && above !== undefined && above.quoteDepth === line.quoteDepth && !above.tableRow
        ? above.indent + above.listWidth
        : undefined;
    if (container === undefined || line.indent < container + INDENT_UNIT) {
      prevBlank = false;
      above = line;
      i++;
      continue;
    }

    const min = container + INDENT_UNIT;
    let last = i;
    let allList = true;
    for (let j = i; j < lines.length; j++) {
      const l = lines[j];
      if (l.blank) continue;
      if (l.quoteDepth !== line.quoteDepth || l.indent < min) break;
      if (l.listWidth === 0 && !l.tableRow) allList = false;
      last = j;
    }
    if (!allList) out.push({ start: lines[i].start, end: lines[last].end });
    above = lines[last];
    prevBlank = false;
    i = last + 1;
  }
  return out;
}

/**
 * The ranges `[\w.+-]+@[\w-]+(?:\.[\w-]+)+` matches with the `g` flag, found in
 * linear time: each `@` with a valid domain after it, extended left over the
 * local-part characters no earlier than the end of the previous match.
 */
export function emailRanges(text: string): Range[] {
  const out: Range[] = [];
  let floor = 0;
  let at = text.indexOf('@');
  while (at !== -1) {
    let start = at;
    while (start > floor && EMAIL_LOCAL_CHAR_RE.test(text.charAt(start - 1))) start--;
    if (start < at) {
      EMAIL_DOMAIN_RE.lastIndex = at;
      const m = EMAIL_DOMAIN_RE.exec(text);
      if (m) {
        const end = at + m[0].length;
        out.push({ start, end });
        floor = end;
        at = text.indexOf('@', end);
        continue;
      }
    }
    at = text.indexOf('@', at + 1);
  }
  return out;
}

/**
 * Inline code spans, CommonMark's way: a run of N backticks opens a span that
 * the next run of exactly N backticks on the same line closes, so
 * ``` ``ashler `x` run`` ``` is one span and the single backtick inside it is
 * text. A run with no partner is literal text. Spans stay on one line, as the
 * single-backtick pattern this replaces (`` `[^`\n]*` ``) did.
 *
 * Linear: one pass collects the runs of each line, and each length keeps a
 * cursor into its own list of runs that only moves forward, so a line full of
 * unmatched runs of many lengths is not rescanned once per run.
 */
export function codeSpanRanges(text: string): Range[] {
  const out: Range[] = [];
  let tick = text.indexOf('`');
  while (tick !== -1) {
    const endOfLine = lineEnd(text, tick);
    const runs: { start: number; len: number }[] = [];
    while (tick !== -1 && tick < endOfLine) {
      let end = tick;
      while (end < endOfLine && text.charCodeAt(end) === 96) end++;
      runs.push({ start: tick, len: end - tick });
      tick = text.indexOf('`', end);
    }
    const byLen = new Map<number, number[]>();
    runs.forEach((r, i) => {
      const list = byLen.get(r.len);
      if (list) list.push(i);
      else byLen.set(r.len, [i]);
    });
    const cursor = new Map<number, number>();
    let i = 0;
    while (i < runs.length) {
      const r = runs[i];
      const list = byLen.get(r.len);
      if (!list) {
        i++;
        continue;
      }
      let k = cursor.get(r.len) ?? 0;
      while (k < list.length && list[k] <= i) k++;
      cursor.set(r.len, k);
      if (k < list.length) {
        const close = runs[list[k]];
        out.push({ start: r.start, end: close.start + close.len });
        i = list[k] + 1;
      } else {
        i++;
      }
    }
  }
  return out;
}

/**
 * The HTML elements whose content is code, keyboard input, program output or
 * script, never prose: `<code>`, `<pre>`, `<kbd>`, `<samp>`, `<script>` and
 * `<style>`.
 */
const HTML_CODE_ELEMENTS = ['code', 'pre', 'kbd', 'samp', 'script', 'style'] as const;

/**
 * One of those opening tags (any case, with attributes), and the closing tag
 * of each. Only real tags: the escaped `&lt;code&gt;` an HTML page uses to
 * show markup as text is prose, and is corrected like any other.
 */
const HTML_CODE_OPEN_RE = new RegExp(`<(${HTML_CODE_ELEMENTS.join('|')})(?=[\\s>/])[^<>]*>`, 'gi');
const HTML_CODE_CLOSE_RE: Readonly<Record<string, RegExp>> = Object.fromEntries(
  HTML_CODE_ELEMENTS.map((name) => [name, new RegExp(`</${name}\\s*>`, 'gi')]),
);

/**
 * `<code>`, `<pre>`, `<kbd>`, `<samp>`, `<script>` and `<style>` elements in
 * HTML (or in markdown, which allows inline HTML), opening tag to closing
 * tag. An element that never closes is literal text, not a range: unlike a
 * fence, a stray `<code>` in a sentence is usually someone naming the tag.
 *
 * Linear: the search for a closing tag starts where the last range ended, and
 * once a tag name has no closing tag left in the text no later opener of that
 * name is searched for again, so each name scans to the end at most once.
 */
export function htmlCodeRanges(text: string): Range[] {
  const out: Range[] = [];
  if (!text.includes('<')) return out;
  const unclosed = new Set<string>();
  HTML_CODE_OPEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HTML_CODE_OPEN_RE.exec(text)) !== null) {
    const name = m[1].toLowerCase();
    if (unclosed.has(name)) continue;
    const close = HTML_CODE_CLOSE_RE[name];
    close.lastIndex = m.index + m[0].length;
    const c = close.exec(text);
    if (!c) {
      unclosed.add(name);
      if (unclosed.size === HTML_CODE_ELEMENTS.length) break;
      continue;
    }
    const end = c.index + c[0].length;
    out.push({ start: m.index, end });
    HTML_CODE_OPEN_RE.lastIndex = end;
  }
  return out;
}

export function collectRanges(text: string): Range[] {
  const ranges: Range[] = indentedCodeRanges(text);
  for (const r of htmlCodeRanges(text)) ranges.push(r);
  // A loop, not push(...): a pasted address list can hold more ranges than a call takes arguments.
  for (const r of emailRanges(text)) ranges.push(r);
  for (const r of codeSpanRanges(text)) ranges.push(r);
  for (const re of [FENCE_RE, TILDE_FENCE_RE, URL_RE, WWW_RE, PATH_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      ranges.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  return ranges;
}

/**
 * `raw` without its trailing run of `.`, `'`, `’` and `-`. A loop rather than
 * `/[.'’\-]+$/u`, which retries from every character of a long run of them
 * that does not reach the end ("a----...b" took seconds for 50 000 dashes).
 * Exported for the suggester's tokenizer, which had the regex.
 */
export function trimTrailingPunct(raw: string): string {
  let end = raw.length;
  while (end > 0 && TRAILING_PUNCT.has(raw.charAt(end - 1))) end--;
  return end === raw.length ? raw : raw.slice(0, end);
}

export function tokenize(text: string, skipCode: boolean): Token[] {
  const ranges = skipCode ? collectRanges(text) : [];
  const tokens: Token[] = [];
  const draft: Array<Omit<Token, 'joinsNext'>> = [];
  let rangeIdx = 0;

  for (const m of rawTokenMatches(text)) {
    let raw = m[0];
    const start = m.index;
    const trimmed = trimTrailingPunct(raw);
    if (trimmed.length === 0) continue;
    raw = trimmed;
    const end = start + raw.length;

    // Advance past ranges that end before this token, then test intersection.
    while (rangeIdx < ranges.length && ranges[rangeIdx].end <= start) rangeIdx++;
    let skipped = false;
    for (let i = rangeIdx; i < ranges.length && ranges[i].start < end; i++) {
      if (ranges[i].end > start) {
        skipped = true;
        break;
      }
    }

    let base = raw;
    if (POSSESSIVE_RE.test(raw) && raw.length > 2) {
      base = raw.slice(0, -2);
    }
    draft.push({
      text: raw,
      start,
      end,
      base,
      baseEnd: start + base.length,
      textLower: foldLower(raw),
      baseLower: foldLower(base),
      skipped,
    });
  }

  for (let i = 0; i < draft.length; i++) {
    const t = draft[i];
    const next = draft[i + 1];
    const joinsNext = next !== undefined && /^\s+$/.test(text.slice(t.end, next.start));
    tokens.push({ ...t, joinsNext });
  }
  return tokens;
}
