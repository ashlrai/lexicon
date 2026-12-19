/**
 * How two spellings compare in the lexicon: trimmed, lowercased and in NFC,
 * so `Café` (precomposed) and `Cafe` plus U+0301 are one canonical or one
 * alias. The store's `spellingKey` is re-exported from `store.js` for callers
 * outside core; `dedupeCaseInsensitive` is internal (not re-exported).
 * Imports nothing: the fold is the bottom of core's comparison stack.
 */

/**
 * The form two spellings are compared in across the store: trimmed,
 * lowercased and in NFC, so `Café` (precomposed) and `Cafe` plus U+0301 are
 * one canonical or one alias.
 */
export function spellingKey(spelling: string): string {
  return spelling.trim().toLowerCase().normalize('NFC');
}

/** True when `a` and `b` are the same spelling under `spellingKey`. */
export function sameSpelling(a: string, b: string): boolean {
  return spellingKey(a) === spellingKey(b);
}

/** Trim, drop empties, dedupe under `spellingKey` (first spelling wins). */
export function dedupeCaseInsensitive(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) continue;
    const key = spellingKey(value);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}
