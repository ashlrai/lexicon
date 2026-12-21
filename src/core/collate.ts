/**
 * One text order for every machine. `localeCompare` without a locale follows
 * the user's (`LANG`, `LC_ALL`), so under `sv_SE.UTF-8` `Äpple` sorted after
 * `Zeta`: the same lexicon listed its stats, suggestions and harvest in
 * another order, and a harvest capped at 5000 files scanned other files.
 * Pure; no IO.
 */
let collator: Intl.Collator | undefined;

/**
 * Printable ASCII in the `en` collation's primary order: space, punctuation
 * and symbols, then digits; the letters follow, each case pair sharing a
 * weight. 0 marks a code unit with no weight here (control characters, which
 * ICU ignores); `primaryWeight` answers for the code units past `~`.
 */
const ASCII_BEFORE_LETTERS = ' _-,;:!?.\'"()[]{}@*/\\&#%`^+<=>|~$0123456789';
const ASCII_WEIGHT = new Uint8Array(128);
for (let i = 0; i < ASCII_BEFORE_LETTERS.length; i++) ASCII_WEIGHT[ASCII_BEFORE_LETTERS.charCodeAt(i)] = i + 1;
for (let i = 0; i < 26; i++) ASCII_WEIGHT[65 + i] = ASCII_WEIGHT[97 + i] = ASCII_BEFORE_LETTERS.length + 1 + i;

/**
 * Letters the `en` collation gives the primary weight of an ASCII letter
 * though Unicode gives them no decomposition, as pairs: the letter, then the
 * ASCII letter it sorts with.
 */
const STROKED = 'ØOøoŁLłlĐDđdÐDðdĦHħh';

/** Primary weights of the code units past ASCII, filled in as they are met. */
const latinWeights = new Map<number, number>();

/**
 * The primary weight of one code unit, or 0 for one `comparePlain` leaves to
 * the collator. Past ASCII that is a letter which is an ASCII letter under
 * combining marks (`é`, `ü`, `ś`, `ệ`: the marks weigh nothing at the
 * primary level) or one of `STROKED`. A letter that expands (`ß`, `æ`), one
 * with a weight of its own (`þ`, `ı`) and every other script stay 0.
 */
function primaryWeight(unit: number): number {
  if (unit < 128) return ASCII_WEIGHT[unit];
  let weight = latinWeights.get(unit);
  if (weight === undefined) {
    weight = 0;
    const char = String.fromCharCode(unit);
    const stroked = STROKED.indexOf(char);
    // A lone surrogate half normalizes to itself, so it stays 0 too.
    const parts = stroked >= 0 ? STROKED[stroked + 1] : char.normalize('NFD');
    const base = parts.charCodeAt(0);
    // An ASCII letter first means the code unit decomposed (or is stroked),
    // and Unicode decomposes none into a letter and anything but combining marks.
    if ((base >= 65 && base <= 90) || (base >= 97 && base <= 122)) weight = ASCII_WEIGHT[base];
    latinWeights.set(unit, weight);
  }
  return weight;
}

/**
 * What the `en` collator answers for two strings, without the collator, or
 * `undefined` when only the collator can say. The collation compares primary
 * weights (which letter, whatever its accents and case) across both strings
 * before anything else, so the first position where they differ decides,
 * whatever code units the two strings share before it. With no such position
 * the shorter string is first when the longer one goes on with a weighted
 * character, and two strings of equal length that differ only in the case of
 * ASCII letters are ordered by the first such letter (lowercase first).
 * Left to the collator: a position where the strings differ and either side
 * has no weight here, and strings that differ only by an accent.
 *
 * Constructing an `Intl.Collator` loads ICU's collation data, 6 to 8 ms of a
 * fresh process, and the SessionStart hook paid it on every session to sort
 * canonicals: at first for any lexicon, then (once printable ASCII was
 * compared here) for any lexicon with one `José` or `Jürgen` in it.
 * tests/collate.test.ts holds this to the collator's own answer, pair by pair.
 */
function comparePlain(a: string, b: string): number | undefined {
  const shared = Math.min(a.length, b.length);
  let caseOrder = 0;
  let accentsAgree = true;
  for (let i = 0; i < shared; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    const wx = primaryWeight(x);
    const wy = primaryWeight(y);
    if (wx === 0 || wy === 0) return undefined;
    if (wx !== wy) return wx < wy ? -1 : 1;
    if (x >= 128 || y >= 128) accentsAgree = false;
    // The same ASCII letter in two cases: the lowercase one has the larger code unit.
    else if (caseOrder === 0) caseOrder = x > y ? -1 : 1;
  }
  if (a.length !== b.length) {
    const longer = a.length > shared ? a : b;
    if (primaryWeight(longer.charCodeAt(shared)) === 0) return undefined;
    return a.length < b.length ? -1 : 1;
  }
  return accentsAgree ? caseOrder : undefined;
}

/**
 * A fixed `en` collation, then code units for the strings it calls equal
 * (`Café` precomposed and with a combining accent), so the result never
 * depends on the user's locale and is a total order. Printable ASCII and
 * accented Latin letters are compared here (`comparePlain`); the collator is
 * built on the first pair that needs it.
 */
export function compareText(a: string, b: string): number {
  const plain = comparePlain(a, b);
  if (plain !== undefined) return plain;
  collator ??= new Intl.Collator('en');
  return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}
