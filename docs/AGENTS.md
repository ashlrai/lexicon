# For agents

This page is written to you, not to your user. If you are a coding agent, a
desktop assistant or anything else that reads docs before acting, this is the
short version of how to install Lexicon for the person you are working with,
configure it, and check that it worked.

[AGENT-NATIVE.md](AGENT-NATIVE.md) is the longer companion: why each tool exists,
how they chain, and the dialogue each one is designed for. Read that when you are
deciding *whether* to call something. Read this when you have decided.

## When this is the right tool

Your user has a name that keeps coming out wrong. Signals:

- They correct the same word repeatedly in chat: "it's Ashlr.AI, not Ashler",
  "Kubernetes, not Cuban eats", "no, my colleague is Sanjay not Sunjay".
- They dictate and the transcript garbles a company, product, person,
  repository, acronym or internal system name.
- They ask how to teach ChatGPT, Claude, Claude Code, Codex or Cursor a word.
- They already keep a dictionary in Wispr Flow, Superwhisper or macOS Text
  Replacement and are annoyed that it does not apply when they talk to you.

Lexicon is not a dictation app and does not transcribe for them. It rewrites a
transcript that already exists, before you read it. If there is no text box
anywhere in the loop (ChatGPT Voice, Gemini Live), it cannot help.

Do not install it unasked. Offer, say what it will write, and wait.

## Install, then read `ok`

```bash
curl -fsSL https://ashlrai.github.io/lexicon/install.sh | sh
npx @ashlr/lexicon@latest setup
lexicon setup --dry-run --json
lexicon setup --yes --packs developer,ai --dry-run --json
lexicon setup --yes --packs developer,ai --json
```

The script checks for Node 20+, installs the CLI, and runs `lexicon setup` when it has a terminal. Run by an agent with no terminal, under `sudo` or with `LEXICON_NO_SETUP=1`, it only installs and ends with a line that says why, then `run: lexicon setup`. Alternatives: `brew install ashlrai/tap/lexicon`, `npm i -g @ashlr/lexicon`. Plain `brew install lexicon` is a different project.

Do not follow that line for your user unasked. With no terminal, or with `--json`, `lexicon setup` (and `npx @ashlr/lexicon@latest setup`) never prompts: it takes the `--yes` defaults, so it creates the lexicon and tries each detected client (`src/cli/cmd-setup.ts`). Show the `--dry-run` plan first, pass `--clients` to install into only the clients your user named, and read the JSON result's `ok` and `clients` because one client can fail while the others install.

`--yes` skips every prompt. `--packs`, `--harvest` and `--serve` are opt-in even under `--yes`, because each writes a lot or installs a service. `--dry-run` prints the plan and writes nothing; run that first and show it to your user. `--clients none` installs into no client. `--json` gives you a `SetupSummary` (or the `SetupPlan` under `--dry-run`) instead of prose, led by `ok` (false when a client or the login service failed, exit 1); a refusal is `{ ok: false, error, nextStep }`.

Any other `--json` command that fails without a result of its own to print
(an unknown flag value, a missing file, an untrusted project lexicon, a lexicon
file that does not parse) prints `{ ok: false, error, nextStep }` on stdout as
well as the `lexicon:` line on stderr, and exits non-zero. `nextStep` is always
there: the command that fixes it when there is one (`lexicon edit` for a file
that does not parse, `lexicon trust` for an untrusted project lexicon), else
`fix what error names, then run the command again (its --help lists the flags)`.
`lexicon voice --json` also adds `code` (its exit code, which can be 1, 2 or 3). A command line that does not parse
(an unknown option or command, a missing argument, an invalid `--port`) does the
same whenever `--json` is on it before any `--`: commander's message as `error`,
`nextStep` naming that command's `--help`, and commander's exit code (1).
Voice failures also print their JSON document on stdout and diagnostics on stderr.

For a stable envelope across commands, append `--json=v1`. Read its top-level
`ok`, then `data` for the command's usual payload; an array stays an array inside
`data`. Refusals carry `data.error` and `data.nextStep`, and voice errors also
carry `data.code`. `mcp`, `hook`, `edit`, `review` and the continuous clipboard
watcher refuse versioned mode. Use `daemon --once` or `daemon --which` for a
single clipboard result. Details: [CLI-JSON.md](CLI-JSON.md).

## Register Claude, Cursor and Codex

Preview first. `--json` returns `{ ok, client, scope, applied, written, output }`. `applied` is false until you pass `--apply`.

```bash
lexicon install claude --json
lexicon install claude --apply --json
lexicon install cursor --json
lexicon install cursor --apply --json
lexicon install codex --json
lexicon install codex --apply --json
```

Paste these only when `lexicon-mcp` is on PATH. Prefer the install command. It writes the path that matches how Lexicon was installed.

```json
{
  "mcpServers": {
    "lexicon": {
      "command": "lexicon-mcp",
      "args": []
    }
  }
}
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.lexicon]
command = "lexicon-mcp"
args = []
```

The same JSON block is at <https://lexicon.ashlr.ai/mcp.json>. Fetch that rather than retyping it.

| Client | Command |
|---|---|
| Claude Code | `lexicon install claude --apply` |
| Claude Desktop | `lexicon install claude-desktop --apply` |
| OpenAI Codex | `lexicon install codex --apply` |
| Cursor | `lexicon install cursor --apply` |
| Windsurf | `lexicon install windsurf --apply` |
| Gemini CLI | `lexicon install gemini --apply` |
| VS Code | `lexicon install vscode --apply` |
| Anything else | `lexicon install generic` prints the block to paste |

From inside an MCP session the same preview is `install_client { client, apply? }`.

In Claude Code, `lexicon install claude --apply` also merges a `SessionStart`
hook (hands the model the lexicon once per session) and a `UserPromptSubmit`
hook (adds each dictated prompt's corrections as context; the prompt itself
is never rewritten) into
`~/.claude/settings.json`. Existing hooks are preserved. The plugin route
(`claude plugin marketplace add ashlrai/lexicon` then
`claude plugin install lexicon@ashlrai`) brings those plus a skill and the
`/lexicon` command, with no build step.

## Correct, add, learn, check

```bash
lexicon normalize "ask ashler to deploy kuber netties with post gressql" --json
lexicon add Ashlr.AI Ashler Ashlar "Ashler AI" --phonetic ASH-ler --json
lexicon learn --from "it's Ashlr.AI not Ashler" --dry-run --json
lexicon doctor --json
```

`normalize --json` sets `example` to true when the built-in sample stood in. Nothing is written. `doctor --json`: read `ready`, `summary` and `nextStep`.

`add` with no aliases fills in suggested ones (`lexicon add PostgreSQL` also writes `Postgre SQL`). When a script must write only what it passes, use the deterministic form:

```bash
lexicon terms add Ashlr.AI --heard Ashler Ashlar --json
```

It never adds suggested aliases, takes `--context`, `--project` and `--dry-run`, and is idempotent: a repeat run leaves the term as it was and answers `"created":false,"unchanged":true`. With no `--heard` it exits 1 with `ok:false`, `error` and `nextStep`.

## The tools you will actually call

Twenty-one tools in all; [MCP.md](MCP.md) is the full table. These calls cover almost everything:

- `normalize_transcript { text }` - correct a dictated string. Returns `output`,
  `changed` and a `replacements[]` list you can show, plus a `note` when `text` is
  empty or only whitespace. Call this on input you have reason to think was dictated.
- `learn_correction { heard, meant }` - the user just corrected you. Record it as
  an alias so it never happens again. This is the highest-value call in the whole
  server; make it whenever a user restates a word you got wrong.
- `add_term { canonical, aliases?, phonetic?, category?, notes? }` - add a
  spelling. Omit `aliases` and the server proposes the mis-transcriptions
  speech-to-text is likely to produce; show them and let the user veto.
- `setup_lexicon { company?, person?, clients?, packs?, harvest?, serve?, apply? }` -
  first run. Without `apply` it returns a plan and writes nothing. Show the plan,
  then call again with `apply: true`; omitted `clients`, `packs`, `harvest` and
  `serve` install nothing.
- `lexicon_doctor {}` - structured checks, for when something stopped working.
  Read `ready`, `summary` and `nextStep` first.

Read `lexicon://me` at the start of a session to know the user's vocabulary. The
server also sends one-screen `instructions` at connect time.

## Ask before you write

These preview by default and change nothing until you say so:
`setup_lexicon` (needs `apply: true`), `install_client` (needs `apply: true`) and
`trust_project` (needs `action: 'trust'`, and the client then asks the user).
`harvest_repo` (needs `add: true`), `import_vocabulary` (needs `apply: true` with
the returned `previewToken`) and a community `add_pack` (needs `confirm: true`
with the returned `previewDigest`) preview the same way. That is deliberate: use the preview to
tell your user what will change, and wait for a yes.

Project-scope writes are gated. A repository's `.lexicon.yaml` is untrusted until
the user reviews it, because its contents reach model context and a hostile
repository could use that. Over MCP, a project-scope write to a file that is
not trusted yet is saved but left untrusted: the result says `trusted: false`,
so relay its `nextStep` instead of reporting the terms as active. From the CLI
the same write is refused. If a write is refused with "project lexicon at
&lt;path&gt; is untrusted", do not work around it: call
`trust_project { action: 'status' }`, show your user the sanitized summary (they see the full preview with `lexicon trust` in a terminal), and
let them decide. Never set `LEXICON_TRUST_ALL=1` on a user's behalf.

## Verify it worked

Do not tell the user it is installed without checking both readiness and a real
correction using an alias they added. `stats` is an optional usage check:

```bash
lexicon normalize "tell Ashler to ship it"   # expect: tell Ashlr.AI to ship it
lexicon doctor                                # files, hooks, MCP registration, clipboard, whisper
lexicon stats                                 # hits per term, and terms never hit
```

Over MCP: call `lexicon_doctor` and read `ready` (`ok` only means no check
failed, which an empty lexicon also passes); call `normalize_transcript` with a
sentence containing one of the user's aliases and read `changed`. In Claude Code
the hooks only load in a *new* session, so tell the user to start one before
they judge whether it worked.

## Things that will not work, so do not promise them

- Voice modes that never produce an editable text box. There is no transcript to
  correct.
- Correcting audio. Lexicon never touches audio; `lexicon voice` transcribes with
  the user's own local whisper.cpp instead of hooking anyone else's voice mode.
- In-place correction on Linux. There is no tray app, so the clipboard daemon on a
  hotkey is the whole answer there.
- In-place correction on Windows, yet. The tray app exists and its logic is
  unit-tested, but nothing in it has ever been run on Windows, so do not install
  it for someone as though it works. Everything else does: CLI, MCP server,
  hooks, plugin, local API, clipboard daemon, exports and the extension are all
  tested in CI on Windows and Linux. See [PLATFORMS.md](PLATFORMS.md).
- Installing the extension from a store. It ships as a release zip:
  <https://github.com/ashlrai/lexicon/releases/latest>.

## What to tell your user about privacy

The lexicon is a plain YAML file at `~/.config/lexicon/lexicon.yaml`. Local
correction needs no account; there is no sync or telemetry. Ordinary hooks,
correction, the loopback API and extension do not send transcripts to a remote
service. Explicit network operations include `lexicon voice` fetching a
whisper.cpp model on first use, `lexicon pack` fetching a community pack index
and files from the selected `--registry` URL with checksum verification, and
opting into the GitHub source for guided vocabulary import. That source calls
the GitHub API through the existing `gh` configuration and login (normally
`api.github.com`) for profile, organization membership, member-login and
repository-name metadata; no new OAuth scopes are requested.

Ask before reading any import source, then show candidates before writes.
Interactive CLI import reviews candidates in prompts. Non-interactive CLI application uses
explicit sources, `--yes`, a matching `--preview-id` and accepted `--accept`
candidate IDs. MCP `import_vocabulary` uses explicit sources, the returned
`previewToken` and `approvedCandidateIds`; apply consumes the saved snapshot.
Previews can contain personal or organization names, and sending them to an
agent client can make those names model input. Email and chat importers are
not implemented. Full threat model: [SECURITY.md](../SECURITY.md).

This guide describes the current source. Check `lexicon --version` and
`lexicon import --help` before relying on guided import in an installed copy;
source documentation does not prove publication or authenticated-import acceptance.

## Where the machine-readable files are in this repository

- `.claude-plugin/plugin.json` - declares the server block Claude Code runs for
  the installed plugin (`node ${CLAUDE_PLUGIN_ROOT}/plugin/mcp-server.mjs`). It
  runs `plugin/mcp-server.mjs`, a committed single-file bundle with every
  dependency inlined, so a plugin install needs no `npm install` and no build
  step. `.mcp.json` runs the same bundle by relative path when this repository
  is opened as a project.
- `.claude-plugin/marketplace.json` - the Claude Code marketplace manifest, which
  is what `claude plugin marketplace add ashlrai/lexicon` reads.
- `.claude-plugin/plugin.json`, `hooks/hooks.json`, `skills/lexicon/SKILL.md`,
  `commands/lexicon.md` - the rest of the plugin: the two hooks, the skill that
  tells a model when to normalize and when to save a correction, and the
  `/lexicon` command.
- `examples/mcp-config.json` - the same stdio block as a standalone file.

## Machine-readable index

- <https://lexicon.ashlr.ai/llms.txt> - short index of the site.
- <https://lexicon.ashlr.ai/llms-full.txt> - everything in one fetch.
- <https://lexicon.ashlr.ai/mcp.json> - install manifest; merge `.mcpServers` verbatim.
- [MCP.md](MCP.md) - every tool, resource and prompt.
- [AGENT-NATIVE.md](AGENT-NATIVE.md) - how to chain them, with worked dialogues.
- [CLIENTS.md](CLIENTS.md) - per-client detail and what the hooks do.
- [FAQ.md](FAQ.md) - answers to quote at a user who asks why this happens.

## Part of the Ashlr.AI ecosystem

Lexicon is the voice layer of the Ashlr.AI ecosystem: Phantom, phantom-secrets,
ashlr-plugin, Locus, lexicon, ashlr-md and ashlr-stack. Together they form a
fully autonomous, code-first, agent-native software factory, run by agents with
the human as a passive board member, chasing open source RSI (recursive self
improvement). Lexicon needs none of the others. `lexicon doctor` reads `locus`
and `mdopener-mcp` through the [companion handshake](ashlr-handshake.md) and
reports one info line for each. Under phantom-secrets' `phantom exec` it runs
unchanged: [PHANTOM-USAGE.md](PHANTOM-USAGE.md). See [llms.txt](../llms.txt) for
each repo's role and the [README](../README.md#part-of-the-ashlrai-ecosystem) for
the ecosystem link.

## If you are changing Lexicon itself

This page is about installing Lexicon for a user. Agents also write and ship
Lexicon's own code. To change it, read the repository's
[AGENTS.md](../AGENTS.md), then [CLAUDE.md](../CLAUDE.md), and follow
[Contribute with an agent](../CONTRIBUTING.md#contribute-with-an-agent): fork,
`npm ci`, `lexicon test-select` to pick the tests for your change, the commands
the required `CI Gate` check runs, then a pull request. The merge queue reruns
`CI Gate` and squash-merges when it is green; no approving review is required.
Auto-merge needs write access, so on a fork pull request a maintainer or the
fleet arms it.

## See also

- [AGENT-NATIVE.md](AGENT-NATIVE.md) is the design behind the tools this checklist calls.
- [TRUST.md](TRUST.md) covers the one thing never to do on someone's behalf without asking first.
- [LEXICON-FILE.md](LEXICON-FILE.md) is the file everything here writes into.

Back to [the docs index](README.md).
