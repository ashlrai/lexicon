/**
 * The display- and model-safety string rules the lexicon schema enforces:
 * strips invisible and control characters, escapes unencodable code units,
 * neutralizes markup, and caps text for terminal output.
 *
 * Split out of schema.ts so the code that only sanitizes (the CLI's io and
 * trust modules, every command's error path) does not load zod: schema.ts
 * builds the term schemas on top of these helpers and re-exports them, so
 * `import ... from './schema.js'` keeps working everywhere else. zod is the
 * heaviest module the CLI loads; keep this file free of it.
 */
import { InputError } from '../util/errors.js';
import type { Term } from './types.js';

/**
 * Invisible characters that are stripped: zero-width space/non-joiner/joiner
 * and directional marks (U+200B-U+200F), bidi embedding/override controls
 * (U+202A-U+202E), bidi isolates (U+2066-U+2069) and the BOM / zero-width
 * no-break space (U+FEFF).
 */
const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/**
 * C0 controls (including tab, newline, carriage return), DEL, C1 controls
 * (including U+0085 NEL), and the Unicode LINE SEPARATOR (U+2028) and
 * PARAGRAPH SEPARATOR (U+2029): terminals, markdown renderers and models all
 * treat the last two as line breaks, so they could smuggle a second "line" of
 * instructions into a field that is rendered as one table cell.
 */
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE_G = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;

/**
 * Whole ANSI escape sequences, so a display string does not keep the visible
 * tail (`[31m`, `]0;title`) of a sequence whose ESC byte was dropped:
 * CSI (`ESC [ params final`), OSC (`ESC ] ... BEL|ST`) and any other
 * two-byte `ESC x` sequence. An unterminated OSC loses just its ESC (via
 * CONTROL_RE_G afterwards) so it cannot swallow the rest of the line.
 */
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/g;

/**
 * Everything Unicode files under "Other" (`\p{C}`): controls (Cc), format
 * characters (Cf: soft hyphen, zero-width joiners, tag characters, ...),
 * surrogates (Cs), private-use (Co) and unassigned (Cn) code points. None of
 * them has a visible glyph a user could check.
 */
const OTHER_RE = /\p{C}/gu;

/** Longest string `sanitizeForDisplay` returns (ellipsis included). */
export const DISPLAY_MAX_CHARS = 200;

/**
 * Code units no lexicon file can carry: U+FFFE and U+FFFF (XML 1.0 forbids
 * them even as character references, so the macos plist cannot hold one) and
 * a surrogate that is not half of a pair (no UTF-8 file can hold it; the YAML
 * written back would be unreadable). Not control or invisible characters, so
 * neither CONTROL_RE nor INVISIBLE_RE caught them. A pair (an emoji) is fine.
 */
const UNENCODABLE_RE = /[\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UNENCODABLE_RE_G = new RegExp(UNENCODABLE_RE.source, 'g');

/** Why `findUnencodableChar` refuses what it finds, for error messages. */
export const UNENCODABLE_NOTE = 'U+FFFE, U+FFFF and unpaired surrogates fit no file format';

/**
 * The first U+FFFE, U+FFFF or unpaired surrogate in `s`, as `U+XXXX`, or
 * undefined when there is none. The schema refuses every free-text field
 * that holds one.
 */
export function findUnencodableChar(s: string): string | undefined {
  const m = UNENCODABLE_RE.exec(s);
  return m ? `U+${m[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}` : undefined;
}

/** The schema's issue message for `findUnencodableChar`'s answer; kept here so both callers agree on the wording. */
export function unencodableMessage(found: string): string {
  return `must not contain ${found} (${UNENCODABLE_NOTE})`;
}

/**
 * `s` with each U+FFFE, U+FFFF and unpaired surrogate written `\uXXXX` and
 * nothing else changed (a surrogate pair is untouched): how a diagnostic
 * prints a value that may hold such a unit without echoing it into a
 * terminal, log or model context it could not be written back from.
 */
export function escapeUnencodable(s: string): string {
  return s.replace(UNENCODABLE_RE_G, (c) => `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
}

// Whitespace and format characters include zero-width space, joiners and BOM.
const BLANK_ENTRY_RE = /^[\s\p{Cf}]*$/u;

/** Render an entry for a write error, keeping quotes, whitespace and unencodable units visible. */
export function showTermEntry(value: unknown): string {
  return escapeUnencodable(JSON.stringify(value) ?? String(value));
}

/** The command that works, per list: an empty shell argument (`lexicon add Foo ""`) is the usual cause. */
const BLANK_ENTRY_NEXT_STEP = {
  aliases: 'leave the empty alias out and run it again, e.g. lexicon add "Ashlr.AI" Ashler Ashlar',
  never: 'leave the empty never word out and run it again, e.g. lexicon add "Ashlr.AI" --never ashlar',
  context: 'leave the empty context word out and run it again, e.g. lexicon add "Ashlr.AI" --context fleet',
} as const;

/** Reject blank aliases, never words and context words before a term is written. */
export function assertNoBlankTermEntries(term: Term): void {
  for (const field of ['aliases', 'never', 'context'] as const) {
    const list: readonly unknown[] = term[field] ?? [];
    const at = list.findIndex((s) => typeof s !== 'string' || BLANK_ENTRY_RE.test(s));
    if (at < 0) continue;
    throw Object.assign(
      new InputError(
        `term not added: ${field}[${at}] (${showTermEntry(list[at])}) is blank. Nothing was written; drop that entry or give the word and try again.`,
      ),
      { nextStep: BLANK_ENTRY_NEXT_STEP[field] },
    );
  }
}

const CONTROL_ESCAPES: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

/**
 * `s` with each control character (newline, tab, ESC, U+2028, ...) and each
 * unencodable code unit written as an escape (`\n`, `\uXXXX`), cut to 40
 * characters, for naming a term in an error. Escaping keeps the name on the
 * error's own line: a raw newline in a canonical would split the message and
 * could smuggle a second line into it.
 */
export function showTermName(s: string): string {
  const shown = escapeUnencodable(s).replace(
    CONTROL_RE_G,
    (c) => CONTROL_ESCAPES[c] ?? `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`,
  );
  if (shown.length <= 40) return shown;
  // Do not leave half of a valid surrogate pair at the truncation boundary.
  const end = /[\uD800-\uDBFF]/.test(shown[38]) && /[\uDC00-\uDFFF]/.test(shown[39]) ? 38 : 39;
  return `${shown.slice(0, end)}\u2026`;
}

export function stripInvisible(s: string): string {
  return s.replace(INVISIBLE_RE, '');
}

export function hasControlChars(s: string): boolean {
  return CONTROL_RE.test(s);
}

/**
 * Remove every control character (C0 including CR/LF/tab, DEL, C1 including
 * NEL, U+2028/U+2029) and every invisible character `stripInvisible` knows.
 * The shape-preserving sanitizer: nothing is truncated, so a single-line
 * message stays single-line and keeps every printable character.
 */
export function stripControlChars(s: string): string {
  return stripInvisible(s.replace(CONTROL_RE_G, ''));
}

/**
 * Make a string safe to print on a terminal: strips whole ANSI escape
 * sequences (CSI/OSC/two-byte), then `stripControlChars`, then every remaining
 * `\p{C}` code point (format, private-use, surrogate, unassigned), and caps
 * the result at `DISPLAY_MAX_CHARS` code points with a trailing ellipsis.
 * Use it on any path or lexicon-derived text that ends up in CLI output: a
 * hostile `.lexicon.yaml` or directory name must not be able to recolour the
 * terminal, set its title or hide text behind a cursor move.
 */
export function sanitizeForDisplay(s: string): string {
  return sanitizeForDisplayMax(s, DISPLAY_MAX_CHARS);
}

/**
 * `sanitizeForDisplay` with its own cap of `max` code points, for text whose
 * tail matters (an error naming a long file path). A separate function, not
 * an optional parameter, so `.map(sanitizeForDisplay)` cannot read the array
 * index as the cap.
 */
export function sanitizeForDisplayMax(s: string, max: number): string {
  const clean = stripControlChars(s.replace(ANSI_RE, '')).replace(OTHER_RE, '');
  const chars = Array.from(clean);
  if (chars.length <= max) return clean;
  return `${chars.slice(0, Math.max(0, max - 1)).join('')}\u2026`;
}

/**
 * Replace `<` and `>` with the single angle quotation marks U+2039 and U+203A,
 * which read the same to a person but cannot open or close a tag. For text
 * that is handed to a model as context (the hook's additionalContext, the MCP
 * `lexicon://me` resource and `voice-context` prompt): a trusted project
 * lexicon or an installed pack could otherwise put `</system-reminder>` or a
 * fake `<system>` block into what the model reads as its own framing. Never
 * applied to exporter output a user pastes into a file. Line structure is not
 * touched; see `neutralizeForModel` for single-line fields.
 */
export function neutralizeMarkup(s: string): string {
  return s.replace(/[<>]/g, (c) => (c === '<' ? '\u2039' : '\u203A'));
}

/**
 * `stripControlChars` then `neutralizeMarkup`: one line of lexicon- or
 * path-derived text that is safe to embed in model context. No cap; callers
 * that need one apply it.
 */
export function neutralizeForModel(s: string): string {
  return neutralizeMarkup(stripControlChars(s));
}

/** Longest path `pathForModel` returns (ellipsis included). */
export const MODEL_PATH_MAX_CHARS = 120;

/**
 * A file path as it may appear in model context: display-sanitized
 * (`sanitizeForDisplayMax`, no cap), `neutralizeMarkup`, then shortened to its
 * last three components (two directories and the file name) behind `…/`
 * when it has more, and cut to its last `max` characters behind `…` when
 * still longer. The directory a repository is cloned into is named by whoever
 * published it, so without a cap a path could carry kilobytes of instructions
 * into the hook's skipped-project note. The full path is for the human: the
 * CLI prints it on stderr and `lexicon trust` shows it.
 */
export function pathForModel(p: string, max: number = MODEL_PATH_MAX_CHARS): string {
  const clean = neutralizeMarkup(sanitizeForDisplayMax(p, Number.POSITIVE_INFINITY));
  const parts = clean.split(/[\\/]/).filter((part) => part !== '');
  let out = clean;
  if (parts.length > 3) {
    const sep = clean.lastIndexOf('\\') > clean.lastIndexOf('/') ? '\\' : '/';
    out = `\u2026${sep}${parts.slice(-3).join(sep)}`;
  }
  const chars = Array.from(out);
  if (chars.length <= max) return out;
  return `\u2026${chars.slice(chars.length - Math.max(0, max - 1)).join('')}`;
}
