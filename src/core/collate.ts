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
 * weight. 0 marks a code unit `compareAscii` leaves to the collator (control
 * characters, which ICU ignores, and everything past `~`).
 */
const ASCII_BEFORE_LETTERS = ' _-,;:!?.\'"()[]{}@*/\\&#%`^+<=>|~$0123456789';
const ASCII_WEIGHT = new Uint8Array(128);
for (let i = 0; i < ASCII_BEFORE_LETTERS.length; i++) ASCII_WEIGHT[ASCII_BEFORE_LETTERS.charCodeAt(i)] = i + 1;
for (let i = 0; i < 26; i++) ASCII_WEIGHT[65 + i] = ASCII_WEIGHT[97 + i] = ASCII_BEFORE_LETTERS.length + 1 + i;

/**
 * What the `en` collator answers for two strings of printable ASCII, without
 * the collator: the first differing primary weight decides, then the shorter
 * string, then the first case difference (lowercase first). `undefined` when
 * either string holds anything else.
 *
 * Constructing an `Intl.Collator` loads ICU's collation data, 6 to 8 ms of a
 * fresh process, and the SessionStart hook paid it on every session to sort
 * canonicals that are almost always ASCII. tests/collate.test.ts holds this
 * to the collator's own answer, pair by pair.
 */
function compareAscii(a: string, b: string): number | undefined {
  const shared = Math.min(a.length, b.length);
  let primary = 0;
  let caseOrder = 0;
  for (let i = 0; i < shared; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    const wx = x < 128 ? ASCII_WEIGHT[x] : 0;
    const wy = y < 128 ? ASCII_WEIGHT[y] : 0;
    if (wx === 0 || wy === 0) return undefined;
    if (primary !== 0) continue;
    if (wx !== wy) primary = wx < wy ? -1 : 1;
    // The same letter in two cases: the lowercase one has the larger code unit.
    else if (caseOrder === 0 && x !== y) caseOrder = x > y ? -1 : 1;
  }
  const longer = a.length > shared ? a : b;
  for (let i = shared; i < longer.length; i++) {
    const x = longer.charCodeAt(i);
    if (x >= 128 || ASCII_WEIGHT[x] === 0) return undefined;
  }
  if (primary !== 0) return primary;
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return caseOrder;
}

/**
 * A fixed `en` collation, then code units for the strings it calls equal
 * (`Café` precomposed and with a combining accent), so the result never
 * depends on the user's locale and is a total order. Printable ASCII is
 * compared here (`compareAscii`); the collator is built on the first pair
 * that needs it.
 */
export function compareText(a: string, b: string): number {
  const ascii = compareAscii(a, b);
  if (ascii !== undefined) return ascii;
  collator ??= new Intl.Collator('en');
  return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}
