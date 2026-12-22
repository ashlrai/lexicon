# The lexicon file

Where your terms live on disk, what a term may contain, and every setting that changes how it is matched.

Two files, merged at load time.

| Scope | Path |
|---|---|
| Global | `$LEXICON_PATH`, else `$XDG_CONFIG_HOME/lexicon/lexicon.yaml`, else `~/.config/lexicon/lexicon.yaml` |
| Project | `.lexicon.yaml`, found by walking up from the current directory to the git root |

Project wins when both define the same canonical (case-insensitive). Aliases from both are unioned. Settings merge key by key with the project's value winning, except `protectedWords`, which are unioned. The walk stops at the git root, and on macOS and Linux it passes over a `.lexicon.yaml` owned by anyone other than you or root. A new project file (`lexicon init --project`, or the first `lexicon add --project`) is created at the git root, or in the current directory outside a repo. Run `lexicon path` to see which files are in play. Commit `.lexicon.yaml` to share a team vocabulary; each teammate approves it once with `lexicon trust` (see [TRUST.md](TRUST.md)).

The global file's directory also holds Lexicon's own state and caches; [the config directory](#the-config-directory) lists them.

A full annotated example is in [examples/lexicon.example.yaml](../examples/lexicon.example.yaml). The short version:

```yaml
version: 1
terms:
  - canonical: Ashlr.AI
    aliases: [Ashler, Ashlar, Ashler AI, Ashley our AI]
    phonetic: ASH-ler
    category: brand
    notes: my company; never write Ashlar
  - canonical: SaaS
    aliases: [sass]
    category: acronym
    never: [sauce]
settings:
  minConfidence: 0.82
  phonetic: true
  fuzzy: true
  skipCode: true
  protectedWords: []
```

## Per term

`canonical`, `aliases`, optional `phonetic`, `category` (`brand`, `person`, `product`, `acronym`, `identifier`, `place`, `other`), `notes`, `never`, `context`, `caseSensitive`. The tool also records `source` and `createdAt`. New hit counts for both global and project terms are kept in `hits.json` next to the global lexicon; `lexicon stats` combines them with any existing `hits:` values in the lexicon files. Those existing values are preserved as a floor, but are not incremented.

### `never`

`never` is a per-term list of words that must not be rewritten to that canonical even when they sound alike. It is how `SaaS` avoids eating every "sauce" in your prompt while still catching "sass".

### `context`

`context` is a per-term list of words that must appear somewhere in the same text before the term may rewrite anything. It is how a canonical that sounds like an everyday word stays off outside its own domain: the `ashlr` pack's `locus` only fires where a fleet word (Ashlr, Phantom, Stacksync) is also in the text, so "Lucas" in a note about a person is left alone. The candidate's own span does not count toward its gate, words inside skipped code spans do count (they are still protected from rewriting), and a text that already spells the term correctly is claimed as itself regardless. The words do not have to sit inside the text being corrected: `normalize()` and `POST /normalize` accept a caller `context` (`recentText`, `bundleId`) whose words count the same way, which is how LexiconBar fires a gated term on the app and the field around the correction. A term with no `context`, or an empty list, is ungated.

## Settings

| Key | Default | Meaning |
|---|---|---|
| `minConfidence` | `0.82` | Minimum confidence a phonetic or fuzzy match needs before it is applied. An exact alias or canonical match scores 1.0, except one the text spells with a word break the term does not have ("open ai" for OpenAI), which scores 0.95, so a value above that refuses it |
| `phonetic` | `true` | Enable double metaphone matching |
| `fuzzy` | `true` | Enable edit-distance matching |
| `protectedWords` | `[]` | Words no term may replace, including explicit aliases. The built-in stoplist separately blocks phonetic and fuzzy guesses |
| `skipCode` | `true` | Leave `code spans`, fenced blocks, URLs, emails and paths alone |

`settings.packs` records which [starter packs](PACKS.md) were installed into that file.

## Editing it

`lexicon edit` opens the global file (`--project` for `.lexicon.yaml`) in `$VISUAL` / `$EDITOR` and validates it when the editor exits, reporting any schema error with the path so your edits are never lost. A trusted project file is re-pinned after the edit. Without a terminal (a pipe, CI, an agent's shell) a terminal editor such as vim or nano is refused rather than left waiting for keys; an editor that opens a window (`VISUAL="code --wait"`) still works.

| Case | What `lexicon edit` does |
|---|---|
| `--dry-run` | Prints `would create` (when the file is missing) and `would open <file>; nothing was written`, exit 0. Starts no editor. |
| No global lexicon yet | Creates it empty first, so the editor opens a valid file. `--project` with no `.lexicon.yaml` exits 1 and suggests `lexicon init --project`. |
| No `$VISUAL` or `$EDITOR` | Prints the path to edit by hand and what to run after saving (`lexicon doctor`, or `lexicon trust` for a project file), exit 0. |
| The editor cannot start | Exit 1, naming the variable and the file to edit directly. |
| The editor exits non-zero (vim `:cq`) | Treated as an aborted edit: nothing is checked or re-trusted, exit 1. |
| The saved file does not parse | Prints the schema error and leaves your edits in the file, exit 1. Fix it and run `lexicon edit` again. |
| The saved file parses | Prints `ok: N terms in <file>`. A project file that was trusted before the edit is re-trusted; one that was not stays untrusted until `lexicon trust`. |
| `--json`, or a term name (`lexicon edit Ashler`) | Refused, exit 1. Edit opens the whole file; to change one term use `lexicon add` and `lexicon remove`, or the MCP tools `add_term` and `remove_term`. |

Parsing is defensive: fields are length-capped and stripped of zero-width and bidi characters, and oversized files are refused. The limits and the reasoning are in [TRUST.md](TRUST.md#the-rest-of-the-hardening).
For examples of validation errors involving invalid code units and shortened term names, see [schema error examples](schema-error-examples.md).

## The config directory

Everything Lexicon keeps for itself sits beside the global lexicon, so `LEXICON_PATH` and `XDG_CONFIG_HOME` move it too.

| Entry | What it holds |
|---|---|
| `trust.json` | The approved project files and the hash each was approved at ([TRUST.md](TRUST.md)) |
| `hits.json` | Per-term hit counts for global and project terms, read by `lexicon stats` |
| `pending-aliases.yaml` | Corrections the Claude Code hook detected, waiting for `lexicon pending` (at most 200) |
| `serve.json` | The local API's bearer token, last port and any extra allowed origins ([LOCAL-API.md](LOCAL-API.md)) |
| `registry/` | Community pack state and cached pack files from `lexicon pack` |
| `voice/` | `history.jsonl` and the recorder's state and log for `lexicon voice` |
| `models/` | whisper.cpp models (`LEXICON_WHISPER_MODELS` puts them elsewhere) |
| `parse-cache.json`, `project-parse-cache.json`, `index-cache.json`, `parse-failure.json` | Caches that keep the hook fast; an entry is reused only for the exact file contents (or matcher inputs) it was built from, so a stale one is never applied |
| `lexicon.yaml.bak`, `lexicon.yaml.1.bak` | The lexicon as it stood before the last write, and an older copy refreshed at most every fifteen minutes. A project `.lexicon.yaml` gets the same pair beside it |
| `node-compile-cache/` | Node's compiled-code cache for the CLI and the hook (Node 22.1 or newer); safe to delete, and `NODE_DISABLE_COMPILE_CACHE=1` turns it off |
| `index-refresh.lock`, `onboard-note.json` | Hook bookkeeping: the background cache refresh, and when the empty-lexicon note was last shown |

A write also holds a short-lived `<file>.lock` beside the file it changes. Outside this directory Lexicon writes only what you ask for: `--out` and the exports from `lexicon setup`, client config files under `--apply`, the login service from `lexicon serve --install` (on macOS its log is `~/Library/Logs/lexicon/serve.log`), and the socket of the resident expander you start with `lexicon daemon --expander` (`$XDG_RUNTIME_DIR/lexicon/expander.sock`, else under `$XDG_STATE_HOME`; a named pipe on Windows).

## See also

- [TRUST.md](TRUST.md) explains why the project file is off until you approve it.
- [MATCHING.md](MATCHING.md) covers how the file is applied to text, and what each setting does to the matcher.
- [ARCHITECTURE.md](ARCHITECTURE.md) shows the module that reads and writes it.

Back to [the docs index](README.md).
