/**
 * Plain string helpers. Dependency-free on purpose: `src/util/` is the bottom
 * of the import graph, so anything may import from it and nothing here may
 * import back. Browser-safe (the extension bundles the importers).
 */

/**
 * `text` without a leading byte order mark. Notepad, PowerShell's
 * Set-Content and some dictionary exports write one, and it is not part of
 * the JSON, YAML, CSV or plain text that follows.
 */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * `value` with every regex metacharacter escaped, so interpolating it into a
 * `new RegExp` pattern matches it literally.
 */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whitespace runs collapsed to a single space, then trimmed. Case is kept. */
export function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Where to cut `text` so at most `max` UTF-16 code units are kept: after the
 * last whitespace within `lookback` code units of the cap (so a word is not
 * split), and never between the halves of a surrogate pair.
 */
export function cutAtWordBoundary(text: string, max: number, lookback: number): number {
  if (text.length <= max) return text.length;
  let cut = Math.max(0, max);
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  for (let i = cut; i > 0 && i > cut - lookback; i--) {
    if (/\s/.test(text.charAt(i - 1))) return i;
  }
  return cut;
}

/** `2 terms` / `1 term`. */
export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** 1-based line number of offset `at`. */
export function lineNumber(text: string, at: number): number {
  let n = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < at; i = text.indexOf('\n', i + 1)) n += 1;
  return n;
}

/** Character offset carried by a `yaml` parse error's `pos` tuple, or `fallback`. */
export function yamlErrorOffset(err: unknown, fallback: number): number {
  const pos = typeof err === 'object' && err !== null ? (err as { pos?: unknown }).pos : undefined;
  return Array.isArray(pos) && typeof pos[0] === 'number' ? pos[0] : fallback;
}

/**
 * `line N: ` for a `yaml` parse error thrown on `text`, or '' when it carries
 * no position. Parsing with `prettyErrors: false` keeps the source line out of
 * the message (it may be untrusted), and with it the line number a hand editor
 * needs. An error found at the end of the file (an unclosed `[` or quote)
 * names the last line with content, where the fix goes, not the blank one after.
 */
export function yamlErrorLine(err: unknown, text: string): string {
  const at = yamlErrorOffset(err, -1);
  if (at < 0) return '';
  return `line ${lineNumber(text, Math.min(at, Math.max(text.trimEnd().length - 1, 0)))}: `;
}

/** Offset of the first character of the line holding `at`. */
export function lineStart(text: string, at: number): number {
  return text.lastIndexOf('\n', Math.max(at - 1, 0)) + 1;
}

/** Offset of the line break ending the line holding `at` (`text.length` when it is the last line). */
export function lineEnd(text: string, at: number): number {
  const i = text.indexOf('\n', at);
  return i === -1 ? text.length : i;
}

/**
 * How this tool formats every JSON document it writes, to a file or to
 * stdout: 2-space indent and one trailing newline, so a config this tool
 * touched stays diffable against one a human edited.
 */
export function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * `s` without ANSI SGR (color and style) sequences, the only escapes the CLI
 * styler emits. Used where a command's styled human output is captured into
 * a `--json` document.
 */
export function stripSgr(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

/**
 * Captured styled output as a `--json` `output` field holds it: SGR stripped
 * (`stripSgr`) and the trailing whitespace dropped, so it lands in the
 * document as one clean string. Install, uninstall and serve used to carry
 * this same composition inline.
 */
export function plain(s: string): string {
  return stripSgr(s).trimEnd();
}
