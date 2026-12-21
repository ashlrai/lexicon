# Harvesting and TODO-style markers

The repository harvester looks for candidate names, not task comments. In
[`src/core/harvest.ts`](../src/core/harvest.ts), the
[generic identifier set](../src/core/harvest.ts#L74) (`GENERIC_IDENTIFIERS`,
identifiers considered too generic to teach an STT engine) ends with these
exact uppercase TODO-style literals:

| Marker | Source |
| --- | --- |
| `TODO` | [Generic identifier set](../src/core/harvest.ts#L138) |
| `FIXME` | [Generic identifier set](../src/core/harvest.ts#L138) |
| `NOTE` | [Generic identifier set](../src/core/harvest.ts#L138) |
| `HACK` | [Generic identifier set](../src/core/harvest.ts#L138) |
| `XXX` | [Generic identifier set](../src/core/harvest.ts#L138) |

They are part of that set, not a separate marker configuration, and the set
holds other generic identifiers too. Its `Set.has` lookup compares the whole
candidate with exact casing. It is not a case-insensitive marker parser or a
substring filter, so a marker-like prefix or suffix (`TodoWidget`,
`QuasarFIXME`) does not reject a whole identifier.

## How the scanners treat them

**Source files.** The identifier scanner reads raw text, comments and strings
included, with `\b[A-Z][a-z0-9]+[A-Z][a-zA-Z0-9]*\b`, then keeps tokens of at
least five characters with at least two uppercase letters that are not in the
generic set. `\b` is a transition between an ASCII word character (`A-Z`,
`a-z`, `0-9`, `_`) and anything else or the edge of the text. The all-uppercase
markers fail that pattern (the first capital must be followed by a lowercase
letter or digit), so they never reach the set lookup through this scanner.
Lowercase `todo` fails it too, and `ToDo` is only four characters. It is a text
scan, not a comment parser: a marker does not suppress the rest of its line, so
`// TODO: QuasarWidget` still yields `QuasarWidget`. Source-only identifiers
are returned only with `symbols: true` or when another source supplies
evidence.

**README prose.** A separate tokenizer with its own capitalization pattern and
stoplists also consults the generic set. `Todo` and `Note` are in the README
stoplist, and sentence-initial words are held back unless they appear
elsewhere in prose. Mixed casings such as `ToDo` can still be proposed as
brands, and `Mastodon` is not rejected for containing `todo`. Candidate buckets
merge names case-insensitively after extraction; that is separate from the
case-sensitive set lookup.

**Other sources.** Dot-TLD brands are scanned separately, so `TODO.AI` can be
proposed even though `TODO` is not. Manifests, directory names and git authors
have their own extraction rules; the generic set is not a global ban on those
strings.

The default minimum count is two, and the candidate limit and other filters
also affect the final list. The examples below use `minCount: 1` to show single
occurrences. Each one is checked against `harvestRepo` by the tests named in
its heading. See [GROWING.md](GROWING.md) for the harvest workflow.

TypeScript callers can request marker locations with
`harvestReport(root, { markerLimit: 50 })`. The optional `markers` array contains
up to that many uppercase marker tokens in scanned source files, each as
`{ marker, file, line }` with a relative file path and a one-based line number.
The scan includes raw source text, including strings and comments, and uses ASCII
word boundaries. Marker locations are separate from vocabulary candidates.

## One line per marker

Tested by `tests/harvest-marker-examples.test.ts`. Put this in `markers.ts` in
an otherwise empty directory and harvest it with `git: false`, `symbols: true`
and `minCount: 1`:

```ts
// TODO: QuasarWidget
// FIXME: NebulaWidget
// NOTE: CometWidget
// HACK: PulsarWidget
// XXX: OrbitWidget
// FixMe: review this
// todo: review this
```

The result is `CometWidget`, `FixMe`, `NebulaWidget`, `OrbitWidget`,
`PulsarWidget` and `QuasarWidget`, each with count one. No marker is proposed.
`FixMe` matches the source pattern and is not the exact set entry `FIXME`;
`todo` does not match the pattern.

## Casing

Tested by `tests/harvest-marker-case-behavior.test.ts`. In `markers.ts`, with
`symbols: true`:

```ts
// FIXME: QuasarWidget
// FixMe: revisit this
// fixme: revisit this
```

The candidates are `QuasarWidget` and `FixMe`. Without `symbols: true` there
are none, since no other source corroborates them. In `README.md`:

```text
We use ToDo and TODO and todo in this project.
```

`ToDo` is proposed as a brand. `TODO` and `todo` do not match the README
capitalization pattern, and `ToDo` is neither the uppercase set entry nor the
stoplisted `Todo`. The example puts it after `We use` because of the
sentence-initial rule.

## Boundaries

Tested by `tests/harvest-marker-boundary-examples.test.ts`. Each row is the
entire contents of a separate `markers.ts`, harvested with `git: false`,
`packages: false`, `symbols: true` and `minCount: 1`. `None` means no
identifier candidate; it does not mean the text was recognized as a task
marker.

| Source text | Identifier candidates | Why |
| --- | --- | --- |
| `// TODO: QuasarWidget` | `QuasarWidget` | The colon and space leave a boundary. |
| `// FIXME: NebulaWidget` | `NebulaWidget` | A different marker also leaves the following name available. |
| `// TODO` | None | The all-uppercase marker fails the PascalCase pattern. |
| `// FIXME` | None | The all-uppercase marker fails the same pattern. |
| `// TodoWidget` | `TodoWidget` | A marker-like prefix is not an exact generic identifier. |
| `// QuasarFIXME` | `QuasarFIXME` | A marker-like suffix does not exclude the whole identifier. |
| `// TODOQuasarWidget` | None | There is no word boundary between the marker and the name. |
| `// FIXME: _NebulaWidget` | None | Underscore is a word character, so it blocks the starting boundary. |
| `// TODO: 2QuasarWidget` | None | A digit also blocks the starting boundary. |
| `// FIXME: NebulaWidget_` | None | Underscore blocks the ending boundary. |
| `// TODO: éQuasarWidget` | `QuasarWidget` | The accented letter is not an ASCII word character. |
| `"FIXME: -NebulaWidget"` | `NebulaWidget` | A hyphen leaves a boundary; strings are scanned too. |
