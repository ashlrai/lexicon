/**
 * XML text escaping, in one place.
 *
 * Two pairs of escapers used to exist: the exporters' (all five predefined
 * entities) and the importers' full decoder in core, and a four-entity pair in
 * the `lexicon serve` service writer (cmd-serve.ts) and reader
 * (serve-paths.ts). The reader also parses `schtasks /Query /XML` output,
 * which Windows writes, not us, so it gets the full decoder too.
 */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** Escape the five predefined XML entities, ampersand first; safe in element text and in either attribute quote. */
export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Decode the five named entities and numeric character references. A numeric
 * reference XML does not allow (NUL, a surrogate, past U+10FFFF) is left as
 * written, like an unknown named entity: `String.fromCodePoint` throws a bare
 * RangeError on the out-of-range ones, which ended a whole import on one bad
 * entry.
 */
export function xmlUnescape(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x';
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      const allowed = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
      return allowed ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body] ?? whole;
  });
}
