# CLI reference

Every command and flag, for when you know what you want to do and need the exact spelling. If you are still deciding, [QUICKSTART.md](QUICKSTART.md) and the task pages in [the docs index](README.md) are better starting points.

Generated from `lexicon --help` (v0.5.17) by `npm run docs:cli`. Do not edit by hand; change the command definitions in `src/cli/` and re-run the generator.

Global option: `--cwd <dir>` sets the directory used to find the project `.lexicon.yaml`.

For agents, append `--json=v1` to any command for one `{ schemaVersion: 1, ok, data }` document. `data` contains the command result, including `error` and `nextStep` on a refusal. Existing `--json` payloads stay compatible. See [CLI-JSON.md](CLI-JSON.md).

## Commands

| Command | Does |
|---|---|
| [`lexicon init [options]`](#lexicon-init) | create the lexicon file (global by default) if it does not exist |
| [`lexicon add [options] <canonical> [aliases...]`](#lexicon-add) | add a term, or merge aliases into an existing one |
| [`lexicon remove\|rm [options] <canonical>`](#lexicon-remove) | remove a term (project lexicon first, then global), or one alias of it with --alias |
| [`lexicon list\|ls [options]`](#lexicon-list) | list terms from the merged global + project lexicon |
| [`lexicon terms [options]`](#lexicon-terms) | list terms (the `list` table under the name "terms"), or add one deterministically with `terms add` |
| [`lexicon normalize [options] [text...]`](#lexicon-normalize) | correct dictated text (from arguments, or stdin when omitted); stdout always round-trips the input, exit 1 if the lexicon could not be read |
| [`lexicon harvest [options] [path]`](#lexicon-harvest) | scan a repository for names worth adding to the lexicon |
| [`lexicon export [options] [format]`](#lexicon-export) | export the merged lexicon for another tool (run without a format to list them) |
| [`lexicon path [options]`](#lexicon-path) | print the resolved global and project lexicon paths |
| [`lexicon doctor\|status [options]`](#lexicon-doctor) | check lexicon files, term conflicts, Claude Code, MCP settings for other clients, the clipboard, voice tools (ffmpeg and whisper-cli) and the lexicon serve login service |
| [`lexicon mcp`](#lexicon-mcp) | start the stdio MCP server (what `claude mcp add` points at) |
| [`lexicon hook`](#lexicon-hook) | run as a Claude Code UserPromptSubmit or SessionStart hook (reads the hook JSON from stdin) |
| [`lexicon daemon [options]`](#lexicon-daemon) | watch the clipboard (macOS, Linux, Windows) and correct dictated text in place |
| [`lexicon test-select [options] [files...]`](#lexicon-test-select) | select tests for changed repository files, falling back to the full suite |
| [`lexicon import [options] [file] [format]`](#lexicon-import) | import an existing dictionary (Wispr Flow, Superwhisper, macOS, espanso, markdown, text, csv, json) into the lexicon, or --guided to harvest names from your contacts, calendar and GitHub |
| [`lexicon install [options] [client]`](#lexicon-install) | print (or with --apply, write) the MCP config for an agent client; no client lists them |
| [`lexicon uninstall [options] [client]`](#lexicon-uninstall) | remove the MCP config (and, for claude, the hooks) lexicon install wrote for a client; nothing else is touched |
| [`lexicon trust [options] [path]`](#lexicon-trust) | approve a project .lexicon.yaml so its terms are merged (shows a preview, then asks on a terminal) |
| [`lexicon untrust [options] [path]`](#lexicon-untrust) | revoke approval for a project .lexicon.yaml |
| [`lexicon learn [options] [words...]`](#lexicon-learn) | record a spelling correction: what STT heard and what you meant |
| [`lexicon stats [options]`](#lexicon-stats) | show term/alias counts, most-used terms and terms that never fired |
| [`lexicon pending [options]`](#lexicon-pending) | review aliases noticed in your corrections; nothing is applied until you accept |
| [`lexicon serve [options]`](#lexicon-serve) | run the local HTTP API on http://127.0.0.1:41733 for extensions, Shortcuts, Raycast and desktop apps |
| [`lexicon voice [options]`](#lexicon-voice) | dictate locally: record the microphone, transcribe with whisper.cpp, correct with the lexicon |
| [`lexicon setup [options]`](#lexicon-setup) | guided first-run: seed the lexicon, harvest the repo, install into your agents and dictation app |
| [`lexicon suggest [options]`](#lexicon-suggest) | suggest aliases, new terms, never-words and stale terms from your voice history |
| [`lexicon review [options]`](#lexicon-review) | walk through existing terms and keep, delete or edit each one |
| [`lexicon edit [options]`](#lexicon-edit) | open the global lexicon (or --project) in $VISUAL/$EDITOR and validate it afterwards |
| [`lexicon pack`](#lexicon-pack) | starter term packs (developer, ai, business, voice-tools, cloud-devops, profession-q8, legal, ashlr, architecture) and community packs (<author>/<name> via --registry): list, add, remove, show, search, update, validate |

## `lexicon`

```text
Usage: lexicon [options] [command]

Personal lexicon for voice-to-agents: fixes the words STT gets wrong before your
agent sees them.

Options:
  -V, --version                           output the version number
  --cwd <dir>                             directory used to find the project .lexicon.yaml; must exist (default: current directory)
  --debug                                 print the stack trace of a failed command (also LEXICON_DEBUG=1)
  -h, --help                              display help for command

Commands:
  init [options]                          create the lexicon file (global by default) if it does not exist
  add [options] <canonical> [aliases...]  add a term, or merge aliases into an existing one
  remove|rm [options] <canonical>         remove a term (project lexicon first, then global), or one alias of it with --alias
  list|ls [options]                       list terms from the merged global + project lexicon
  terms [options]                         list terms (the `list` table under the name "terms"), or add one deterministically with `terms add`
  normalize [options] [text...]           correct dictated text (from arguments, or stdin when omitted); stdout always round-trips the input, exit 1 if the lexicon could not be read
  harvest [options] [path]                scan a repository for names worth adding to the lexicon
  export [options] [format]               export the merged lexicon for another tool (run without a format to list them)
  path [options]                          print the resolved global and project lexicon paths
  doctor|status [options]                 check lexicon files, term conflicts, Claude Code, MCP settings for other clients, the clipboard, voice tools (ffmpeg and whisper-cli) and the lexicon serve login service
  mcp                                     start the stdio MCP server (what `claude mcp add` points at)
  hook                                    run as a Claude Code UserPromptSubmit or SessionStart hook (reads the hook JSON from stdin)
  daemon [options]                        watch the clipboard (macOS, Linux, Windows) and correct dictated text in place
  test-select [options] [files...]        select tests for changed repository files, falling back to the full suite
  import [options] [file] [format]        import an existing dictionary (Wispr Flow, Superwhisper, macOS, espanso, markdown, text, csv, json) into the lexicon, or --guided to harvest names from your contacts, calendar and GitHub
  install [options] [client]              print (or with --apply, write) the MCP config for an agent client; no client lists them
  uninstall [options] [client]            remove the MCP config (and, for claude, the hooks) lexicon install wrote for a client; nothing else is touched
  trust [options] [path]                  approve a project .lexicon.yaml so its terms are merged (shows a preview, then asks on a terminal)
  untrust [options] [path]                revoke approval for a project .lexicon.yaml
  learn [options] [words...]              record a spelling correction: what STT heard and what you meant
  stats [options]                         show term/alias counts, most-used terms and terms that never fired
  pending [options]                       review aliases noticed in your corrections; nothing is applied until you accept
  serve [options]                         run the local HTTP API on http://127.0.0.1:41733 for extensions, Shortcuts, Raycast and desktop apps
  voice [options]                         dictate locally: record the microphone, transcribe with whisper.cpp, correct with the lexicon
  setup [options]                         guided first-run: seed the lexicon, harvest the repo, install into your agents and dictation app
  suggest [options]                       suggest aliases, new terms, never-words and stale terms from your voice history
  review [options]                        walk through existing terms and keep, delete or edit each one
  edit [options]                          open the global lexicon (or --project) in $VISUAL/$EDITOR and validate it afterwards
  pack                                    starter term packs (developer, ai, business, voice-tools, cloud-devops, profession-q8, legal, ashlr, architecture) and community packs (<author>/<name> via --registry): list, add, remove, show, search, update, validate
  help [command]                          display help for command

Start here: lexicon setup (the guided first run), or lexicon add "Ashlr.AI" Ashler to add one term.
Check an install: lexicon doctor
For agents: append --json=v1 for { schemaVersion: 1, ok, data }.

Exit codes:
0  ok
1  failed (usage error, not found, or a runtime failure); stderr and the --json error say which

Under --json a failure prints {"ok":false,"error":"plain words","nextStep":"what to do"} on stdout.
lexicon voice keeps its own codes: 1 error, 2 ffmpeg/whisper-cli missing, 3 nothing heard.
```

## `lexicon init`

```text
Usage: lexicon init [options]

create the lexicon file (global by default) if it does not exist

Options:
  --project   create a project .lexicon.yaml at the git root (or cwd) instead
  --dry-run   report the file it would create and trust; write nothing
  --json      print { ok: true, scope, path, created } as JSON (plus trust for
              --project)
  -h, --help  display help for command
```

## `lexicon add`

```text
Usage: lexicon add [options] <canonical> [aliases...]

add a term, or merge aliases into an existing one

Arguments:
  canonical              the correct spelling, e.g. "Ashlr.AI"
  aliases                what STT actually writes, e.g. Ashler Ashlar

Options:
  --phonetic <hint>      pronunciation hint, e.g. ASH-ler
  --category <category>  brand|person|product|acronym|identifier|place|other
  --notes <text>         free text shown to the agent
  --project              write to the project lexicon instead of the global one
  --suggest              append auto-generated likely misspellings (automatic
                         when no aliases are given)
  --dry-run              report the term and aliases it would create or merge;
                         write nothing
  -i, --interactive      confirm suggested aliases as a checklist, then ask for
                         phonetic hint and category
  --never <word...>      words that must never be rewritten to this term even if
                         they sound alike, e.g. --never sauce
  --context <word...>    words that must also appear in the text for this term
                         to apply, e.g. --context ashlr phantom
  --json                 print { ok: true, term, path, created, scope, suggested
                         } as JSON (suggested: the generated aliases this call
                         added), plus unchanged, conflicts and note when they
                         apply
  -h, --help             display help for command
```

## `lexicon remove`

```text
Usage: lexicon remove|rm [options] <canonical>

remove a term (project lexicon first, then global), or one alias of it with
--alias

Options:
  --alias <alias>  remove only this alias from the term and keep the term (exit
                   1 when the term or alias is unknown)
  --dry-run        report the term or alias it would remove; write nothing
  --project        only look in the project lexicon
  --global         only look in the global lexicon (not with --project)
  --json           print { ok: true, canonical, removed } as JSON (exit 1 when
                   not found, with ok: false and error), plus stillIn when a
                   copy is left in the other lexicon file and untrustedProject
                   when the untrusted project lexicon has one; with --alias also
                   alias, aliases and paths
  -h, --help       display help for command
```

## `lexicon list`

```text
Usage: lexicon list|ls [options]

list terms from the merged global + project lexicon

Options:
  --json                 print terms as JSON (a bare array)
  --full                 print { ok: true, terms, counts, paths } as JSON, ok
                         and then the object MCP list_terms returns, plus
                         projectTrust, skippedProject and note when an untrusted
                         project lexicon was left out, or note alone when
                         nothing matched, and page { offset, limit?, returned,
                         nextOffset? } with --offset or --limit (nextOffset is
                         the next page's --offset, while matches remain)
                         (implies --json)
  --category <category>  only this category
  --query <text>         only terms whose canonical or aliases contain this text
  --offset <n>           skip this many matching terms first (default 0)
  --limit <n>            print at most this many matching terms (default: every
                         one)
  -h, --help             display help for command
```

## `lexicon terms`

```text
Usage: lexicon terms [options] [command]

list terms (the `list` table under the name "terms"), or add one
deterministically with `terms add`

Options:
  --json                     print terms as JSON (a bare array), as list --json
  --full                     print the object MCP list_terms returns as JSON, as
                             list --full (implies --json)
  --category <category>      only this category
  --query <text>             only terms whose canonical or aliases contain this
                             text
  --offset <n>               skip this many matching terms first (default 0)
  --limit <n>                print at most this many matching terms (default:
                             every one)
  -h, --help                 display help for command

Commands:
  add [options] <canonical>  add a term with the spellings it is heard as;
                             deterministic (no suggested aliases) and idempotent
                             (a second identical run changes nothing)
```

## `lexicon normalize`

```text
Usage: lexicon normalize [options] [text...]

correct dictated text (from arguments, or stdin when omitted); stdout always
round-trips the input, exit 1 if the lexicon could not be read

Options:
  --json                print ok: true and the full NormalizeResult as JSON ({
                        ok: false, error, nextStep } and the unchanged input
                        when the lexicon fails to load; { ok: false, error,
                        nextStep } alone for a bad --min-confidence), plus
                        example: true when the built-in example terms stood in
                        and projectTrust, skippedProject and note when an
                        untrusted project lexicon was left out
  --diff                print a summary of replacements to stderr (with --json
                        too)
  --dry-run             print the replacement summary to stderr and the text
                        unchanged to stdout
  --min-confidence <n>  minimum confidence (0..1) for fuzzy/phonetic matches
  --no-phonetic         disable phonetic matching
  --no-fuzzy            disable fuzzy (edit-distance) matching
  --include-untrusted   merge the project .lexicon.yaml even if it has not been
                        trusted
  -h, --help            display help for command
```

## `lexicon harvest`

```text
Usage: lexicon harvest [options] [path]

scan a repository for names worth adding to the lexicon

Arguments:
  path               repository root (default: cwd)

Options:
  --limit <n>        max candidates (default 50, at most 1000)
  --min-count <n>    minimum occurrences for a name found only in file text
                     (default 2); the directory name, git authors, package names
                     and dot-TLD brands (Ashlr.AI) are proposed at any count
  --add              add candidates (with suggested aliases) to the project
                     lexicon; on a terminal this walks them one by one
  -i, --interactive  walk candidates one by one: y add, n skip, e edit aliases,
                     c category, a add all, q quit
  --yes              with --add: add every candidate without prompting
  --dry-run          with --add: report the terms it would add or merge; write
                     nothing
  --symbols          also propose names seen only as a code symbol (off: they
                     are what you type, not what you say)
  --json             print candidates as JSON (a bare array; with --add it is
                     printed after the writes, the add summary goes to stderr,
                     and a failed write prints only { ok: false, error, added,
                     created, merged, path })
  --full             print { ok: true, root, candidates, count } as JSON, the
                     keys MCP harvest_repo returns, plus added, created, merged
                     and path with --add (implies --json)
  -h, --help         display help for command
```

## `lexicon export`

```text
Usage: lexicon export [options] [format]

export the merged lexicon for another tool (run without a format to list them)

Options:
  --out <file>                write to a file instead of stdout
  --dry-run                   with --out: report the export format, terms, bytes
                              and path; write nothing
  --category <categories...>  only these categories, space- or comma-separated
  --limit <n>                 cap the number of terms, applied after --category,
                              keeping the most hits first (at equal hits brand,
                              person and product terms first, then canonical A
                              to Z); csv, wispr, superwhisper, macos and espanso
                              (one row per alias) count only terms that have an
                              alias; at most 10000
  --json                      print { ok: true, format, terms, bytes, path }
                              after writing --out, or { ok: true, format, terms,
                              bytes, content } with the export as a string
                              without it; { ok: true, formats } with no format
                              (plus rows for the one-row-per-alias formats,
                              dropped (one sentence per kind of entry the format
                              left out to fit its target, also printed on stderr
                              without --json), and projectTrust, skippedProject
                              and note when an untrusted project lexicon was
                              left out)
  -h, --help                  display help for command
```

## `lexicon path`

```text
Usage: lexicon path [options]

print the resolved global and project lexicon paths

Options:
  --json      print { ok: true, global, project } as JSON (project is null when
              there is no project lexicon)
  -h, --help  display help for command
```

## `lexicon doctor`

```text
Usage: lexicon doctor|status [options]

check lexicon files, term conflicts, Claude Code, MCP settings for other
clients, the clipboard, voice tools (ffmpeg and whisper-cli) and the lexicon
serve login service

Options:
  --json      print the report as JSON ({ ok, ready, summary, nextStep, checks,
              ... } plus error, the first failing check, when ok is false; as
              the lexicon_doctor MCP tool returns it). With --fix: { mode, plan,
              outcome }
  --fix       preview safe repairs (writes nothing): create a missing global
              lexicon, move aside an unusable trust, hits, pending or index
              cache file
  --apply     with --fix: make the repairs, backing up each file first (exit 1
              if one was skipped)
  -h, --help  display help for command
```

## `lexicon mcp`

```text
Usage: lexicon mcp [options]

start the stdio MCP server (what `claude mcp add` points at)

Options:
  -h, --help  display help for command
```

## `lexicon hook`

```text
Usage: lexicon hook [options]

run as a Claude Code UserPromptSubmit or SessionStart hook (reads the hook JSON
from stdin)

Options:
  -h, --help  display help for command
```

## `lexicon daemon`

```text
Usage: lexicon daemon [options]

watch the clipboard (macOS, Linux, Windows) and correct dictated text in place

Options:
  --once            correct the clipboard once and exit (for a keyboard shortcut
                    after dictating)
  --json            print a JSON result with --once or --which; watching needs a
                    one-shot mode
  --paste           with --once: send Cmd+V afterwards (macOS only; needs
                    Accessibility permission)
  --interval <ms>   poll interval in milliseconds (at least 20; a smaller value
                    is raised to 20, with a warning) (default: 250)
  --dry-run         report corrections without writing to the clipboard
  --quiet           do not print corrections
  --backend <name>  force a clipboard backend: pbcopy|wl|xclip|xsel|powershell
  --which           print the detected clipboard backend and exit
  --expander        opt in: run the resident expander instead, answering
                    keystrokes and corrections over a local socket
  --socket <path>   with --expander: the socket to listen on (default
                    $XDG_RUNTIME_DIR/lexicon/expander.sock)
  -h, --help        display help for command
```

## `lexicon test-select`

```text
Usage: lexicon test-select [options] [files...]

select tests for changed repository files, falling back to the full suite

Arguments:
  files       repository-relative changed paths (default: git changes including
              untracked files)

Options:
  --json      print the selection and command argument arrays as JSON
  -h, --help  display help for command
```

## `lexicon import`

```text
Usage: lexicon import [options] [file] [format]

import an existing dictionary (Wispr Flow, Superwhisper, macOS, espanso,
markdown, text, csv, json) into the lexicon, or --guided to harvest names from
your contacts, calendar and GitHub

Arguments:
  file                   file to import, or - for stdin (not used with --guided)
  format                 one of: auto, wispr, superwhisper, macos, espanso,
                         markdown, text, csv, json (default: auto)

Options:
  --format <format>      same as the positional format argument
  --project              write to the project lexicon instead of the global one
  --dry-run              print what would be added without writing
  --source <source>      source recorded on each term (default: import)
  --category <category>  category applied to imported terms that lack one
  --guided               guided vocabulary import: pick sources (contacts,
                         calendar, github) and approve each candidate before it
                         is written
  --sources <list>       with --guided: explicit comma-separated sources to
                         harvest (required non-interactively)
  --limit <n>            with --guided: max candidates to review (default: 50)
  -y, --yes              with --guided: apply approved candidate ids (requires
                         --sources, --preview-id and --accept)
  --preview-id <digest>  with --guided --yes: digest returned by the prior JSON
                         preview
  --accept <ids>         with --guided --yes: comma-separated candidate ids the
                         user approved
  --home <dir>           with --guided: treat <dir> as the home directory
                         (mainly for tests)
  --json                 print the result as JSON
  -h, --help             display help for command
```

## `lexicon install`

```text
Usage: lexicon install [options] [client]

print (or with --apply, write) the MCP config for an agent client; no client
lists them

Arguments:
  client           one of: claude, codex, cursor, windsurf, gemini,
                   claude-desktop, vscode, generic

Options:
  --apply          write the config file (merge; existing keys are kept)
  --scope <scope>  user|project (project = the repo-level config file)
  --project        same as --scope project
  --home <dir>     treat <dir> as the home directory (mainly for tests)
  --json           print { ok: true, client, scope, applied, written, output }
                   as JSON ({ ok: false, error, nextStep } for an unknown client
                   or scope)
  -h, --help       display help for command
```

## `lexicon uninstall`

```text
Usage: lexicon uninstall [options] [client]

remove the MCP config (and, for claude, the hooks) lexicon install wrote for a
client; nothing else is touched

Arguments:
  client           one of: claude, codex, cursor, windsurf, gemini,
                   claude-desktop, vscode

Options:
  --dry-run        print what would be removed; write nothing
  --scope <scope>  user|project (project = the repo-level config file), as for
                   install
  --project        same as --scope project
  --home <dir>     treat <dir> as the home directory (mainly for tests)
  --json           print { ok: true, client, scope, dryRun, changes, output } as
                   JSON ({ ok: false, error, nextStep } on a refusal)
  -h, --help       display help for command
```

## `lexicon trust`

```text
Usage: lexicon trust [options] [path]

approve a project .lexicon.yaml so its terms are merged (shows a preview, then
asks on a terminal)

Arguments:
  path        lexicon file or project directory (default: the project
              .lexicon.yaml for the current directory)

Options:
  --list      list trusted project lexicons and whether they still match
  -y, --yes   trust without asking (required off a terminal)
  --dry-run   show the preview and the pin it would write; ask nothing, pin
              nothing
  --json      print the result as JSON: ok, then the object MCP trust_project
              returns, with the full preview where MCP has a summary (with
              --list: { ok, registry, trustAll, trusted })
  -h, --help  display help for command
```

## `lexicon untrust`

```text
Usage: lexicon untrust [options] [path]

revoke approval for a project .lexicon.yaml

Arguments:
  path        lexicon file or project directory (default: the project
              .lexicon.yaml for the current directory)

Options:
  --dry-run   report the registry entry it would remove; write nothing
  --json      print { ok, action, path, removed, registry, summary } as JSON, as
              MCP trust_project returns it plus ok
  -h, --help  display help for command
```

## `lexicon learn`

```text
Usage: lexicon learn [options] [words...]

record a spelling correction: what STT heard and what you meant

Arguments:
  words              <heard> <meant>, or a sentence like "Ashler -> Ashlr.AI"

Options:
  --from <sentence>  parse a natural-language correction, e.g. "it's Ashlr.AI
                     not Ashler" (instead of <heard> <meant>, not with them)
  --project          write to the project lexicon (default: the file that
                     already holds the meant term, else the global one)
  --dry-run          report what would be learned; write nothing
  --json             print the result as JSON
  -h, --help         display help for command
```

## `lexicon stats`

```text
Usage: lexicon stats [options]

show term/alias counts, most-used terms and terms that never fired

Options:
  --json      print the stats as JSON
  -h, --help  display help for command
```

## `lexicon pending`

```text
Usage: lexicon pending [options] [command]

review aliases noticed in your corrections; nothing is applied until you accept

Options:
  --json                     print { ok: true, file, pending } as JSON, each
                             entry with alreadyKnown
  -h, --help                 display help for command

Commands:
  list [options]             list pending aliases
  accept [options] [ids...]  learn pending aliases (as lexicon learn does) and
                             remove them from the queue
  reject [options] [ids...]  drop pending aliases without learning them
```

## `lexicon serve`

```text
Usage: lexicon serve [options]

run the local HTTP API on http://127.0.0.1:41733 for extensions, Shortcuts,
Raycast and desktop apps

Options:
  --port <n>     port to listen on (default 41733; 0 picks a free port)
  --host <host>  interface to bind (default 127.0.0.1; anything else is exposed
                 to the network)
  --json         print the listening info (or the --show, --status, --pair,
                 --install or --uninstall result) as JSON, led by ok (for
                 --status, ok equals up)
  --quiet        do not log each request; failures and start/stop are still
                 printed (the installed service runs with it; refused with
                 --show, --status, --pair, --install, --uninstall)
  --show         print the URL and bearer token (for the extension options page)
                 and exit
  --status       check whether the server is up and exit
  --pair         open http://127.0.0.1:41733/pair in your browser so the
                 extension pairs itself, and exit
  --install      install as a login service (launchd on macOS, systemd --user on
                 Linux, a Scheduled Task on Windows)
  --uninstall    remove the login service
  -h, --help     display help for command
```

## `lexicon voice`

```text
Usage: lexicon voice [options]

dictate locally: record the microphone, transcribe with whisper.cpp, correct
with the lexicon

Options:
  --toggle               hotkey mode: first call starts recording in the
                         background, second call stops and transcribes. the
                         first call records with its --device and --seconds, the
                         second transcribes and delivers with its own --model,
                         --lang, --translate, --no-prompt, --no-history, --copy
                         and --paste, so give both calls the same flags
  --status               print "recording since <time>" (exit 0) or "idle" (exit
                         1)
  --list-devices         print the audio input devices ffmpeg can see
  --seconds <n>          stop recording after n seconds instead of waiting for
                         Enter (with --toggle, at most 600)
  --device <name|index>  input device (default: the system default microphone)
  --model <name|path>    whisper model: a name like base.en or small.en
                         (auto-downloaded) or a ggml file (default: "base.en")
  --lang <code>          spoken language (default: "en")
  --translate            translate to English (whisper -tr)
  --no-prompt            do not pass the lexicon canonicals as the whisper
                         initial prompt
  --no-history           do not append to voice/history.jsonl
  --copy                 also put the corrected text on the clipboard
  --paste                copy and paste into the frontmost app (macOS; needs
                         Accessibility permission)
  --json                 print { ok: true, raw, output, replacements, summary,
                         model, seconds, ms } as JSON (with --toggle, a press
                         that starts prints {"status":"recording"}; with
                         --status, { ok: true, recording: true, since, pid }
                         while recording or { ok: false, recording: false } when
                         idle); every failure prints { ok: false, error,
                         nextStep?, code } with code the exit code (over the
                         result when there is text, e.g. nothing heard or a
                         failed --paste)
  --quiet                no status lines on stderr
  -h, --help             display help for command
```

## `lexicon setup`

```text
Usage: lexicon setup [options]

guided first-run: seed the lexicon, harvest the repo, install into your agents
and dictation app

Options:
  -y, --yes           take every default without prompting
  --clients <list>    comma-separated clients to install into, or none (default:
                      detect; one of claude, codex, cursor, windsurf, gemini,
                      claude-desktop, vscode)
  --company <name>    company or product name to seed (as you want it spelled;
                      one line, at most 80 characters)
  --person <name>     your name to seed, one line of at most 80 characters
                      (default: git user.name, global then this repo, or
                      $GIT_AUTHOR_NAME)
  --phonetic <hint>   pronunciation hint for the company term, e.g. ASH-ler
  --app <app>         dictation app to export for: wispr|superwhisper|macos|none
  --export-dir <dir>  where to write the dictation export (default: ~/Desktop)
  --harvest           add the repo names to the project lexicon (with --yes it
                      is skipped unless this is passed)
  --packs <list>      comma-separated starter packs to install, or none
                      (default: a checklist on a terminal, nothing with --yes;
                      one of developer, ai, business, voice-tools, cloud-devops,
                      profession-q8, legal, ashlr, architecture)
  --no-packs          skip the starter packs (no prompt)
  --no-harvest        skip the repo harvest (no prompt)
  --serve             install the local API login service (with --yes it is
                      skipped unless this is passed)
  --no-serve          skip installing the local API login service (no prompt)
  --dry-run           detect and suggest only; write nothing and print what a
                      run would do
  --reseed            also seed the guessed person/company (git user.name,
                      package scope) when the lexicon already has terms
  --home <dir>        treat <dir> as the home directory (mainly for tests)
  --json              print a machine-readable summary on stdout, led by ok
                      (progress goes to stderr; a refusal prints { ok: false,
                      error, nextStep })
  -h, --help          display help for command
```

## `lexicon suggest`

```text
Usage: lexicon suggest [options]

suggest aliases, new terms, never-words and stale terms from your voice history

Options:
  --json           print the suggestions as JSON; with --yes, one document
                   naming what was applied and the file each went to
  --apply          walk the suggestions one by one: y apply, n skip, a apply all
                   remaining, q quit
  --yes            apply every suggestion at or above 0.80 confidence without
                   asking
  --harvest [dir]  also harvest a repository for new-term candidates (default:
                   the --cwd directory); an explicit --cwd harvests too
  --limit <n>      max suggestions (default 20, at most 500)
  --project        write new terms to the project lexicon instead of the global
                   one
  -h, --help       display help for command
```

## `lexicon review`

```text
Usage: lexicon review [options]

walk through existing terms and keep, delete or edit each one

Options:
  --dry-run              walk through the review and report the changes; write
                         nothing
  --never-hit            only terms that have never fired (0 hits)
  --project              review the project .lexicon.yaml instead of the global
                         file
  --global               review the global lexicon (the default)
  --category <category>  only this category
  --json                 refused (exit 1): review asks about each term; prints {
                         ok: false, error, nextStep } naming list --json, remove
                         and add, and the MCP tools
  -h, --help             display help for command
```

## `lexicon edit`

```text
Usage: lexicon edit [options]

open the global lexicon (or --project) in $VISUAL/$EDITOR and validate it
afterwards

Options:
  --dry-run   report the file it would create or open; do not launch an editor
              or write anything
  --project   open the project .lexicon.yaml instead of the global file
  --json      refused (exit 1): edit opens an editor; prints { ok: false, error,
              nextStep } naming add, remove and the MCP tools
  -h, --help  display help for command
```

## `lexicon pack`

```text
Usage: lexicon pack [options] [command]

starter term packs (developer, ai, business, voice-tools, cloud-devops,
profession-q8, legal, ashlr, architecture) and community packs (<author>/<name>
via --registry): list, add, remove, show, search, update, validate

Options:
  -h, --help                  display help for command

Commands:
  list|ls [options]           list the available packs and which are installed
  add [options] <name...>     install one or more packs into the global lexicon
                              (existing terms only gain aliases);
                              <author>/<name> installs a community pack after a
                              preview
  remove|rm [options] <name>  remove a pack; terms you edited since (hits, extra
                              aliases) are kept
  show [options] <name>       print the terms and aliases a pack contains
  search [options] <query>    search community packs in a registry index by
                              name, title, description or author
  update [options] [refs...]  re-check installed community packs against a fresh
                              index; every changed pack is previewed and
                              confirmed, never silent
  validate [options] <file>   check a pack file against the community publish
                              bar (schema, author, the ordinary-word guard)
```

## Nested commands

All options below come from each command's `--help`; use it for defaults and argument descriptions. Global `--cwd <dir>` also applies. Write examples preview with `--dry-run`. The registry and pack-file examples run from a source checkout.

| Command | Does | Options | Example |
|---|---|---|---|
| `lexicon terms add [options] <canonical>` | add a term with the spellings it is heard as; deterministic (no suggested aliases) and idempotent (a second identical run changes nothing) | `--heard <aliases...>`, `--context <words...>`, `--project`, `--dry-run`, `--json`, `-h, --help` | `lexicon terms add Ashlr.AI --heard Ashler --dry-run --json` |
| `lexicon pending list [options]` | list pending aliases | `--json`, `-h, --help` | `lexicon pending list --json` |
| `lexicon pending accept [options] [ids...]` | learn pending aliases (as lexicon learn does) and remove them from the queue | `--all`, `--dry-run`, `--json`, `-h, --help` | `lexicon pending accept --all --dry-run --json` |
| `lexicon pending reject [options] [ids...]` | drop pending aliases without learning them | `--all`, `--dry-run`, `--json`, `-h, --help` | `lexicon pending reject --all --dry-run --json` |
| `lexicon pack list\|ls [options]` | list the available packs and which are installed | `--json`, `--registry <index>`, `--project`, `-h, --help` | `lexicon pack list --json` |
| `lexicon pack add [options] <name...>` | install one or more packs into the global lexicon (existing terms only gain aliases); <author>/<name> installs a community pack after a preview | `--project`, `--registry <index>`, `-y, --yes`, `--dry-run`, `--json`, `-h, --help` | `lexicon pack add developer --dry-run --json` |
| `lexicon pack remove\|rm [options] <name>` | remove a pack; terms you edited since (hits, extra aliases) are kept | `--project`, `--registry <index>`, `--dry-run`, `--json`, `-h, --help` | `lexicon pack remove developer --dry-run --json` |
| `lexicon pack show [options] <name>` | print the terms and aliases a pack contains | `--registry <index>`, `--json`, `-h, --help` | `lexicon pack show developer --json` |
| `lexicon pack search [options] <query>` | search community packs in a registry index by name, title, description or author | `--registry <index>`, `--json`, `-h, --help` | `lexicon pack search cardiology --registry registry/index.example.yaml --json` |
| `lexicon pack update [options] [refs...]` | re-check installed community packs against a fresh index; every changed pack is previewed and confirmed, never silent | `--project`, `--registry <index>`, `-y, --yes`, `--dry-run`, `--json`, `-h, --help` | `lexicon pack update --dry-run --json` |
| `lexicon pack validate [options] <file>` | check a pack file against the community publish bar (schema, author, the ordinary-word guard) | `--strict`, `--json`, `-h, --help` | `lexicon pack validate registry/packs/cardiology.yaml --json` |

## See also

- [MCP.md](MCP.md) has the same capabilities as tools your agent can call.
- [GROWING.md](GROWING.md) covers the commands that fill the lexicon for you.
- [LEXICON-FILE.md](LEXICON-FILE.md) is the file these commands read and write.

Back to [the docs index](README.md).
