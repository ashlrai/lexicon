# Schema error examples

What `parseLexicon` throws when a lexicon holds U+FFFE, U+FFFF or an unpaired
UTF-16 surrogate, how it picks the code unit it names, and how it labels the
term. Limits on lengths and counts are in the
[schema limit reference](schema-limit-reference.md).

Each example below is the complete error after the YAML is parsed, checked
against the parser by `tests/schema-error-examples.test.ts`. A `\uXXXX`
sequence inside a double-quoted YAML string produces that code unit; the
backslash escapes in an error are literal display text. Paths use zero-based
indexes. Other surfaces may add their own context around the message.

## Which fields are checked

The term-level check (`refuseUnencodable` in [schema.ts](../src/core/schema.ts))
covers a term's `canonical`, `aliases`, `never`, `context`, `phonetic`, `notes`
and `createdAt`. The settings lists `protectedWords` and `packs` are checked
entry by entry, and their errors carry no term name. Each affected field or
list entry gets its own error. A valid surrogate pair, such as an emoji, is
accepted. This check rejects U+FFFE and U+FFFF specifically; it is not a
blanket rejection of every Unicode noncharacter.

Before validation, specified invisible characters are stripped and outer
whitespace trimmed; empty list entries are removed, so a list index refers to
the cleaned list. `parseLexicon` lists at most 20 issues, then reports how many
remain.

<!-- schema-example -->
```yaml
terms:
  - canonical: "Acme\uFFFE"
    aliases: ["bad\uFFFF", "x\uD800"]
    context: ["ok", "ctx\uDC00"]
settings:
  protectedWords: ["bad\uFFFF"]
  packs: ["bad\uD800"]
```

```text
Invalid lexicon:
  - terms[0].canonical: must not contain U+FFFE (U+FFFE, U+FFFF and unpaired surrogates fit no file format) in term "Acme\uFFFE"
  - terms[0].aliases[0]: must not contain U+FFFF (U+FFFE, U+FFFF and unpaired surrogates fit no file format) in term "Acme\uFFFE"
  - terms[0].aliases[1]: must not contain U+D800 (U+FFFE, U+FFFF and unpaired surrogates fit no file format) in term "Acme\uFFFE"
  - terms[0].context[1]: must not contain U+DC00 (U+FFFE, U+FFFF and unpaired surrogates fit no file format) in term "Acme\uFFFE"
  - settings.protectedWords[0]: must not contain U+FFFF (U+FFFE, U+FFFF and unpaired surrogates fit no file format)
  - settings.packs[0]: must not contain U+D800 (U+FFFE, U+FFFF and unpaired surrogates fit no file format)
```

The unpaired high surrogate U+D800 has no low surrogate after it, and the
unpaired low surrogate U+DC00 has no high surrogate before it; each is reported
by its own code unit.

## Which code unit is named

`findUnencodableChar` scans a string left to right in UTF-16 code unit order
and returns the first U+FFFE, U+FFFF or unpaired surrogate as `U+XXXX`. The
choice is positional, not a priority by code value or type, and only the first
invalid unit of each field or entry is named. A high surrogate followed by a low
surrogate is a valid pair and neither half is reported.

In the first alias below, the rocket is a valid pair and U+FFFF comes before
U+FFFE. In the second alias the unpaired high surrogate comes first. The
settings entry has an unpaired low surrogate after a valid pair. The leading
blank alias is removed, so the two alias errors use indexes 0 and 1.

<!-- schema-example -->
```yaml
terms:
  - canonical: Rocket
    aliases: ["  ", "🚀\uFFFF\uFFFE", "\uD800x\uFFFE"]
settings:
  protectedWords: ["🚀\uDC00\uFFFF"]
```

```text
Invalid lexicon:
  - terms[0].aliases[0]: must not contain U+FFFF (U+FFFE, U+FFFF and unpaired surrogates fit no file format) in term "Rocket"
  - terms[0].aliases[1]: must not contain U+D800 (U+FFFE, U+FFFF and unpaired surrogates fit no file format) in term "Rocket"
  - settings.protectedWords[0]: must not contain U+DC00 (U+FFFE, U+FFFF and unpaired surrogates fit no file format)
```

Replace or remove the reported unit in the original entry and validate again:
the next invalid unit in that entry is then reported. A term whose fields fail
their type checks (a numeric `canonical`, say) reports that first; its invalid
units are named on the next pass.

## The term name in the error

The `in term "…"` label comes from `showTermName` in
[schema.ts](../src/core/schema.ts). It is always the canonical name, even when a
different field failed, and it is a label only, not a repair to the input or a
serialized copy of the name. It is built in three steps:

1. The canonical is cleaned first: invisible characters stripped, surrounding
   whitespace trimmed.
2. Every U+FFFE, U+FFFF and unpaired surrogate becomes `\uXXXX` with four
   uppercase hex digits, six UTF-16 code units. Every control character is
   escaped too, so the error stays on one line: newline, carriage return and tab
   as `\n`, `\r` and `\t`, any other (ESC, NEL, U+2028, ...) as `\uXXXX`. Ordinary
   quotes and backslashes are left alone.
3. A label of at most 40 UTF-16 code units is shown in full. A longer one keeps
   its first 39 units and adds `…`. When the cut would land on the first half of
   a valid surrogate pair it backs off one unit, so the label never holds half
   a pair.

The cutoff counts UTF-16 code units after escaping, not bytes, Unicode code
points or graphemes, and it can split an escape. It limits only the label, not
the length of a valid canonical (see the `word` limit).

| Cleaned canonical | Label in the error | Why |
| --- | --- | --- |
| `Acme` followed by U+FFFE and U+D800 | `Acme\uFFFE\uD800` | Both units are escaped. |
| 34 `A`s followed by U+FFFF | 34 `A`s followed by `\uFFFF` | The escaped label is exactly 40 units. |
| 35 `A`s followed by U+FFFF | 35 `A`s followed by `\uFF…` | The 41-unit label is cut inside the escape. |
| 41 `A`s | 39 `A`s followed by `…` | A valid but long canonical is only shortened in the label. |

<!-- schema-example -->
```yaml
terms:
  - canonical: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\uFFFF"
```

```text
Invalid lexicon:
  - terms[0].canonical: must not contain U+FFFF (U+FFFE, U+FFFF and unpaired surrogates fit no file format) in term "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\uFFFF"
```

<!-- schema-example -->
```yaml
terms:
  - canonical: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\uFFFF"
```

```text
Invalid lexicon:
  - terms[0].canonical: must not contain U+FFFF (U+FFFE, U+FFFF and unpaired surrogates fit no file format) in term "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\uFF…"
```

<!-- schema-example -->
```yaml
terms:
  - canonical: AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
    notes: "bad\uDC00"
```

```text
Invalid lexicon:
  - terms[0].notes: must not contain U+DC00 (U+FFFE, U+FFFF and unpaired surrogates fit no file format) in term "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA…"
```

A canonical holding a control character fails on its own, and the label on
another field's error shows the character escaped:

<!-- schema-example -->
```yaml
terms:
  - canonical: "Acme\tTools"
    aliases: ["bad\uFFFF"]
```

```text
Invalid lexicon:
  - terms[0].canonical: must not contain control characters or newlines
  - terms[0].aliases[0]: must not contain U+FFFF (U+FFFE, U+FFFF and unpaired surrogates fit no file format) in term "Acme\tTools"
```

Use the field path and the original input to find the full name and replace the
offending code unit; a shortened label may not hold the whole name or escape.
