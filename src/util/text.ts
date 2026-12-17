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

/** Offset of the first character of the line holding `at`. */
export function lineStart(text: string, at: number): number {
  return text.lastIndexOf('\n', Math.max(at - 1, 0)) + 1;
}

/** Offset of the line break ending the line holding `at` (`text.length` when it is the last line). */
export function lineEnd(text: string, at: number): number {
  const i = text.indexOf('\n', at);
  return i === -1 ? text.length : i;
}
