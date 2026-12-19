# Lexicon schema limit reference

How many terms and entries a lexicon file can hold, and how long each piece of
text can be. Every limit is inclusive and applies to one parsed lexicon file
(`LexiconSchema`, `TermSchema` and `parseLexicon`), not to the separate limits
the CLI, MCP tools, importers or exporters add. The public contract is the
[schema contract](CONTRACT.md#srccoreschemats); the numbers live in
[caps.ts](../src/core/caps.ts) and are re-exported as `LIMITS` by
[schema.ts](../src/core/schema.ts), which enforces them. File size and other
operational limits are in the contract. Error messages for invalid characters
are in [schema error examples](schema-error-examples.md).

## Count limits (how many)

| Limit | Maximum | Applies to | Enforced in `schema.ts` |
| --- | ---: | --- | --- |
| `aliases` | 64 | Entries per term's `aliases`, `never` or `context` list, and per `settings.packs` list; each list has its own cap | `buildTerm` (`WordList`, `OptionalWordList`), `buildSettings` |
| `terms` | 5000 | Terms per lexicon file | `buildLexicon`: `z.array(term).max(LIMITS.terms)` |
| `protectedWords` | 1000 | Entries in `settings.protectedWords` per lexicon file | `buildSettings` |

## Text-length limits (how long)

| Limit | Maximum | Applies to | Enforced in `schema.ts` |
| --- | ---: | --- | --- |
| `word` | 80 | Unicode code points per `canonical`, each `aliases`, `never` or `context` entry, and each `settings.protectedWords` or `settings.packs` entry | `NonEmptyWord`, `CleanWordList` |
| `text` | 200 | Unicode code points per `phonetic` or `notes` field | `SafeString(LIMITS.text)` |
| `createdAt` | 64 | Unicode code points in a term's `createdAt`; a literal in `buildTerm`, not a `LIMITS` member | `SafeString(64)` |

Outside the file schema, `MAX_CORRECTION_LENGTH` (60, in `caps.ts`) caps each
side of a `learn_correction` pair.

## Counting rules

- **Counts and lengths are independent.** A term with 64 aliases of 80 characters each is valid. 65 aliases is not, however short they are; one 81-character alias is not, however few there are. A term can hold 64 aliases, 64 `never` words and 64 `context` words at once.
- **Lengths are measured after cleaning.** Specified invisible characters (such as the zero-width space) are stripped and outer whitespace trimmed first. A supplementary character such as an emoji counts as one code point; combining marks count separately. A canonical must stay nonempty; an empty YAML `notes:` or `phonetic:` is treated as absent.
- **Empty list entries are dropped before counting; duplicates still count.** A raw list longer than 64 can pass when the extra entries clean to nothing, and 65 copies of one word fail.
- **Absent and null collections.** An absent or null `terms` or `aliases` becomes an empty array; an absent or null `never` list stays absent, while an explicit `never: []` stays present. A null entry in any list is an error.
- **Per file, not merged.** A global file and a trusted project file each get their own 5000 terms.
- **Characters.** Control characters, line breaks, U+FFFE, U+FFFF and unpaired surrogates are rejected in every field; see the contract and the [error examples](schema-error-examples.md).

## Errors at the boundary

One over a count cap fails with a `too_big` issue at the list's own path:

```text
terms[0].aliases: at most 64 aliases per term
terms[0].never: at most 64 never words per term
terms[0].context: at most 64 context words per term
settings.protectedWords: at most 1000 protected words
terms: at most 5000 terms
```

`settings.packs` produces the matching line: `settings.packs: at most 64 packs`. <!-- check-facts:ignore (the literal schema message, not a starter pack count) -->

One over a length cap reports the field, for example
`terms[0].canonical: must be at most 80 characters`. `parseLexicon` prefixes
the issues with `Invalid lexicon:` and lists each on its own line.

Once a cleaned list is over its cap, the count error is the only issue for that
list: a 65th alias that is also too long or holds a control character still
produces just the `at most 64` line. A non-string entry never reaches the count;
it fails the earlier `z.array(z.string())` stage and reports `invalid_type` at
its own index (for example `aliases[64]`) with no count error beside it. Inside
the cap, an invalid entry reports only its own problem at its index. Over-cap
lists report independently, and a count error neither hides nor is hidden by
errors in other fields.

## Contract and source comparison

The numerical `LIMITS` values stated in the contract agree with the source.
The contract's `LIMITS` summary names only canonical and alias for `word`, and
only aliases and `never` for `aliases`. The schema additionally applies `word`
to `never`, `context`, `settings.protectedWords`, and `settings.packs` entries,
and applies `aliases` to the `context` and `settings.packs` lists. The schema's
separate 64-code-point `createdAt` limit is also absent from that summary.
These are omissions in the contract's summary, not conflicting numerical
values.

## Examples at and beyond the limits

These use `parseLexicon` from `@ashlr/lexicon`; a rejected input throws an
`Invalid lexicon` error. Run it with Node.js in a project with the package
installed (`tests/schema-limit-reference.test.ts` runs it against the source):

```js
import assert from 'node:assert/strict';
import { parseLexicon } from '@ashlr/lexicon';

// word: each canonical, alias and never word has an 80-code-point cap.
const word = '🙂'.repeat(80);
assert.equal(parseLexicon({ terms: [{ canonical: word, aliases: [word] }] }).terms[0].canonical, word);
assert.throws(() => parseLexicon({ terms: [{ canonical: `${word}🙂` }] }), /canonical: must be at most 80 characters/);
assert.throws(() => parseLexicon({ terms: [{ canonical: 'X', aliases: [`${word}🙂`] }] }), /aliases\[0\]: must be at most 80 characters/);
assert.throws(() => parseLexicon({ terms: [{ canonical: 'X', never: [`${word}🙂`] }] }), /never\[0\]: must be at most 80 characters/);
// Padding and the zero-width space are removed before measuring.
assert.equal(parseLexicon({ terms: [{ canonical: `  ${word}\u200b  ` }] }).terms[0].canonical, word);

// text: notes and phonetic each have their own 200-code-point cap.
const text = '🙂'.repeat(200);
const term = parseLexicon({ terms: [{ canonical: 'X', notes: `  ${text}\u200b  `, phonetic: text }] }).terms[0];
assert.equal(term.notes, text);
assert.equal(term.phonetic, text);
assert.throws(() => parseLexicon({ terms: [{ canonical: 'X', notes: `${text}🙂` }] }), /notes: must be at most 200 characters/);
assert.throws(() => parseLexicon({ terms: [{ canonical: 'X', phonetic: `${text}🙂` }] }), /phonetic: must be at most 200 characters/);

// aliases: aliases, never and context each have their own 64-entry cap per term.
const aliases = Array.from({ length: 64 }, (_, i) => `alias${i}`);
const never = Array.from({ length: 64 }, (_, i) => `never${i}`);
const context = Array.from({ length: 64 }, (_, i) => `context${i}`);
const lists = parseLexicon({ terms: [{ canonical: 'X', aliases: [...aliases, ' '], never, context }] }).terms[0];
assert.equal(lists.aliases.length, 64); // The blank is removed before counting.
assert.equal(lists.never.length, 64);
assert.equal(lists.context.length, 64);
assert.throws(() => parseLexicon({ terms: [{ canonical: 'X', aliases: [...aliases, 'extra'] }] }), /aliases: at most 64 aliases per term/);
assert.throws(() => parseLexicon({ terms: [{ canonical: 'X', never: [...never, 'extra'] }] }), /never: at most 64 never words per term/);
assert.throws(() => parseLexicon({ terms: [{ canonical: 'X', context: [...context, 'extra'] }] }), /context: at most 64 context words per term/);

// settings: packs shares the 64-entry cap; protectedWords allows 1000 entries.
const packs = Array.from({ length: 64 }, (_, i) => `pack${i}`);
const protectedWords = Array.from({ length: 1000 }, (_, i) => `word${i}`);
const settings = parseLexicon({ settings: { packs, protectedWords } }).settings;
assert.equal(settings.packs.length, 64);
assert.equal(settings.protectedWords.length, 1000);
assert.throws(() => parseLexicon({ settings: { packs: [...packs, 'extra'] } }), /settings\.packs: at most 64 packs/); // check-facts:ignore (the schema message, not a starter pack count)
assert.throws(() => parseLexicon({ settings: { protectedWords: [...protectedWords, 'extra'] } }), /settings\.protectedWords: at most 1000 protected words/);

// createdAt: a term's createdAt has a 64-code-point cap.
const createdAt = '🙂'.repeat(64);
assert.equal(parseLexicon({ terms: [{ canonical: 'X', createdAt }] }).terms[0].createdAt, createdAt);
assert.throws(() => parseLexicon({ terms: [{ canonical: 'X', createdAt: `${createdAt}🙂` }] }), /createdAt: must be at most 64 characters/);

// terms: the cap applies to the file, not to each individual term.
const terms = Array.from({ length: 5000 }, (_, i) => ({ canonical: `Term${i}` }));
assert.equal(parseLexicon({ terms }).terms.length, 5000);
assert.throws(() => parseLexicon({ terms: [...terms, { canonical: 'Overflow' }] }), /terms: at most 5000 terms/);
```
