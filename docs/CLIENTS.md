# Install into your agents

One lexicon file, one command per client. `lexicon setup` runs all of this for every client it detects; this page is what it does, and how to do it by hand.

- [Claude Code](#claude-code)
- [Other agent clients](#other-agent-clients)
- [Any MCP client](#any-mcp-client)
- [ChatGPT, Claude.ai, Grok and other browser chats](#chatgpt-claudeai-grok-and-other-browser-chats)
- [Everything else on your desktop](#everything-else-on-your-desktop)

## Claude Code

Three options, from most to least integrated. `lexicon setup` and `lexicon install claude --apply` perform option b for you.

### a. Plugin

```bash
claude plugin marketplace add ashlrai/lexicon
claude plugin install lexicon@ashlrai
```

Or inside a Claude Code session: `/plugin marketplace add ashlrai/lexicon` then `/plugin install lexicon@ashlrai`. The marketplace manifest is [.claude-plugin/marketplace.json](../.claude-plugin/marketplace.json).

The plugin ships:

- `.claude-plugin/plugin.json`: the manifest, which declares the `lexicon` MCP server (`node ${CLAUDE_PLUGIN_ROOT}/plugin/mcp-server.mjs`).
- `hooks/hooks.json`: a `SessionStart` hook that hands the model your lexicon once per session and a `UserPromptSubmit` hook that adds each dictated prompt's corrections as `additionalContext` (the prompt itself is never rewritten). Both are described under [What the hooks do](#what-the-hooks-do).
- `skills/lexicon/SKILL.md`: tells Claude when to normalize, when to save a correction, when to ask "did you mean", and how to run setup, doctor and suggestions.
- `commands/lexicon.md`: the `/lexicon` command (`/lexicon`, `/lexicon add X as Y, Z`, `/lexicon remove X`, `/lexicon remove Y from X`, `/lexicon learn Y -> X`, `/lexicon stats`, `/lexicon harvest [path]`, `/lexicon export <format>`, `/lexicon setup`, `/lexicon doctor`, `/lexicon suggest [n]`, `/lexicon trust [path]`, `/lexicon trust off [path]`, `/lexicon normalize <text>`, `/lexicon packs`, `/lexicon packs add <name>`, `/lexicon import <file>`, `/lexicon import contacts|calendar|github`, `/lexicon install <client>`). The `packs add`, `import` and `install` forms show what they would write and wait for a yes. Anything else, ask in plain words and Claude picks the MCP tool.

The plugin is self-contained. `.claude-plugin/plugin.json` and `hooks/hooks.json` run `plugin/mcp-server.mjs` (which loads `plugin/mcp-main.mjs`) and `plugin/hook.mjs` (which loads `plugin/hook-main.mjs`), bundles committed to the repo with every dependency inlined. A plugin install is a bare clone with no `npm install` and no build step, and that is all it needs: the only runtime requirement is Node 20 or newer on your `PATH`. The bundles are produced by `npm run build:bundle`; `npm run check:bundle` fails when they are out of date with `src/`. Pull requests run only the fast `CI Gate`, so that drift is caught by the daily full CI suite on `main` and by the release workflow, not on the pull request.

### b. Manual

Run these commands with the `claude` CLI on `PATH`.

```bash
lexicon install claude          # print what would change
lexicon install claude --apply  # do it
```

(`lexicon install-claude` is a hidden alias of the same command, kept working for older scripts.)

Without `--apply` it prints the three steps. With `--apply` it performs the first two:

1. Registers the MCP server: `claude mcp add --scope user lexicon -- node "<install path>/plugin/mcp-server.mjs"`. Use `--scope project` to register it in the current repo instead. When `LEXICON_PATH` or `LEXICON_CWD` is set in the shell you install from, it is passed along as `-e LEXICON_PATH=<absolute path>` (see [Your lexicon path travels with the install](#your-lexicon-path-travels-with-the-install)). When a `lexicon` server is already registered, a registration an earlier install wrote from another location (a deleted checkout, an npx cache, a moved global install) is repointed at this one and the output names the old and new launch; a server named `lexicon` that the install did not write is left alone.
2. Merges `SessionStart` and `UserPromptSubmit` hooks running `node "<install path>/plugin/hook.mjs"` (timeout 5s) into `~/.claude/settings.json` (`$CLAUDE_CONFIG_DIR/settings.json` when that is set). With `--scope project` they go into the repo's shared `.claude/settings.json` under the current directory instead, beside the `.mcp.json` step 1 writes, so the whole install is the repo's and nothing lands in your user settings; the output names the file as project scope. Existing hooks are kept. The fragment is in [examples/claude-settings.hook.json](../examples/claude-settings.hook.json).
3. Reminds you to add "Read the `lexicon://me` resource before interpreting dictated text" to your `CLAUDE.md`.

Paths are absolute. The hook command is always quoted, and the printed `claude mcp add` line quotes the path when it contains a space or a shell character, so an install path with spaces works. The bundles under `plugin/` are preferred (the npm package ships them too); a checkout that only ran `npm run build` falls back to `dist/mcp/server.js` and `dist/hooks/user-prompt-submit.js`. `lexicon doctor` checks that the plugin or the hooks are in place. With the plugin installed (listed in `~/.claude/plugins/installed_plugins.json` or enabled in `settings.json`), a user-scope `lexicon install claude` (and `install_client` or `setup_lexicon` for `claude`) changes nothing and says so, because the plugin already runs the server and both hooks and a second copy would add every hook note twice; `--scope project` still writes the repo's config.

Manual installs do not load `skills/lexicon/SKILL.md`; the hook notes and the tool descriptions carry the instructions. Install the plugin (option a) to get the skill and the `/lexicon` command.

### c. Minimal

No hook, no MCP. Paste the markdown export into `CLAUDE.md` so the model at least knows the right spellings.

```bash
lexicon export claude-md >> CLAUDE.md
```

### What the hooks do

Claude Code hooks cannot rewrite the prompt. The `UserPromptSubmit` hook does not try. It runs `normalize` on the submitted text and, only if something changed, returns an `additionalContext` note:

```text
Voice lexicon corrections for this prompt (the user dictated; apply these):
"Ashler" -> "Ashlr.AI" (alias, 1.00)
"head sner" -> "Hetzner" (alias, 1.00)
Corrected prompt:
tell Ashlr.AI to ship it to Hetzner
```

The model starts the turn already knowing that "Ashler" means "Ashlr.AI". A prompt over 8000 characters is not repeated back, and a list of corrections over about 4000 characters merges repeats into one line with a count and ends with how many more were left out. When nothing changed it prints nothing. It always exits 0, logs errors to stderr only, and measures about 100ms end to end including Node startup (budget 200ms), so a broken lexicon never blocks a prompt. It also bumps each matched term's `hits` counter in the background, so `lexicon stats` counts hook matches from any session, including headless and scripted ones.

When the prompt itself is a correction ("it's Ashlr.AI, not Ashlar", "Ashlar -> Ashlr.AI", "replace Ashlar with Ashlr.AI", "it's Ashlr.AI not Ashlar. remember that.") the hook adds one more line asking the model to call `learn_correction` with `heard: "Ashlar", meant: "Ashlr.AI"`. A message with several corrections ("it's Vercel not versel. Also it's Supabase not super base.") gets one such line for each, up to five. On a correction prompt the hook does not normalize the words being corrected: "Ashlar" is left as the user wrote it, is not counted as a hit, and the rest of the prompt is still corrected. The hook never writes to the lexicon; the model makes the call, so a false positive costs nothing.

The same file runs as the `SessionStart` hook (startup, resume, clear and compact). It emits the `claude-md` export of your merged lexicon as `additionalContext`, so the spellings reach the model once per session even if it never reads `lexicon://me`. The context is capped at about 4000 characters; a longer table keeps your most used terms (then brand, person and product names) and ends with "... N more terms; read the lexicon://me resource for more, or call the list_terms tool to look any term up." An empty lexicon emits a short onboarding note instead, at most once a day, asking the model to offer `setup_lexicon`. An untrusted project file adds one line naming its path, never its contents (see [TRUST.md](TRUST.md)); the table gives up room for that line, so the whole context stays within the cap.

### Headless and scripted use

Both hooks fire in print mode (`claude -p "..."`), so a scripted run gets the same corrections as an interactive one. In a session that is not in bypass-permissions mode, pre-approve the tools with `--allowedTools mcp__lexicon` (the whole server) or list them, for example `--allowedTools mcp__lexicon__normalize_transcript mcp__lexicon__learn_correction`. To test writes without touching your real file set `LEXICON_PATH=/tmp/lex.yaml` in the environment of the `claude` process; the hook and the MCP server it spawns both inherit it.

```bash
LEXICON_PATH=/tmp/lex.yaml claude -p "it's Ashlr.AI not Ashlur. remember that." --allowedTools mcp__lexicon
```

## Other agent clients

`lexicon install <client>` prints the MCP config the client needs, with the absolute path to the installed server. Add `--apply` to merge it into the client's config file (existing keys and other servers are kept; running it twice is a no-op).

```bash
lexicon install codex            # print the [mcp_servers.lexicon] block for ~/.codex/config.toml
lexicon install codex --apply    # write it
```

| Client | Command | Writes |
|---|---|---|
| Claude Code | `lexicon install claude` | `claude mcp add` + hooks in `~/.claude/settings.json` |
| OpenAI Codex CLI | `lexicon install codex` | `~/.codex/config.toml` (`[mcp_servers.lexicon]`) |
| Cursor | `lexicon install cursor` | `~/.cursor/mcp.json` |
| Windsurf | `lexicon install windsurf` | `~/.codeium/windsurf/mcp_config.json` |
| Gemini CLI | `lexicon install gemini` | `~/.gemini/settings.json` (top-level `mcpServers`) |
| Claude Desktop | `lexicon install claude-desktop` | `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS), `%APPDATA%\Claude\claude_desktop_config.json` (Windows), `~/.config/Claude/claude_desktop_config.json` (Linux) |
| VS Code | `lexicon install vscode` | `~/Library/Application Support/Code/User/mcp.json` (macOS), `~/.config/Code/User/mcp.json` (Linux), `%APPDATA%\Code\User\mcp.json` (Windows). Note: VS Code uses `servers`, not `mcpServers`, and each entry carries `"type": "stdio"` |
| Anything else | `lexicon install` | prints the generic `mcpServers` snippet |

### Cursor on Windows

For a user-level Cursor MCP installation on Windows, the configuration file is
`%USERPROFILE%\.cursor\mcp.json` (the Windows form of `~/.cursor/mcp.json`).
From PowerShell, install Lexicon and write the configuration with:

```powershell
npx -y @ashlr/lexicon@latest install cursor --apply
```

When Lexicon is run through `npx`, the generated Cursor entry starts the MCP
server with `npx -y @ashlr/lexicon@<version> mcp`, so it does not point at an
npm cache directory that may later be deleted. To configure only the current
project, add `--project --apply`; that writes `.cursor\mcp.json` in the project
directory instead.

`--project` (or `--scope project`) writes the repo-level file instead where the client has one: `./.codex/config.toml`, `./.cursor/mcp.json`, `./.gemini/settings.json`, `./.vscode/mcp.json`. Windsurf and Claude Desktop have no project-level config and `--project` is refused for them. Every client ends with the same hint: `lexicon export claude-md >> <rules file>` (`CLAUDE.md`, `AGENTS.md` for Codex, `.cursor/rules/lexicon.mdc`, `GEMINI.md`, `.windsurfrules`, `.github/copilot-instructions.md`; for Claude Desktop, the project instructions or Settings > Profile > preferences) so the model prefers the canonical spellings even when it does not call the tool.

`--json` prints `{ ok: true, client, scope, applied, written, output }`, where `written` lists each file `--apply` touched with `created`, `updated` or `unchanged` (empty for a preview), and `{ ok: false, error, nextStep }` for an unknown client or scope. With no client named, `lexicon install` (or `lexicon install generic`) prints the generic snippet with the resolved server path and the supported client names; `--apply` and `--project` are refused there, because there is no generic file to write.

### Your lexicon path travels with the install

When `LEXICON_PATH` or `LEXICON_CWD` is set in the shell you run `lexicon install` from, the install writes it into the client's `lexicon` entry as an absolute path (a relative value is resolved against the current directory). A GUI client such as Claude Desktop, Cursor or VS Code does not start from your shell, so without this its server would read `~/.config/lexicon/lexicon.yaml` instead of the file you installed from.

```bash
LEXICON_PATH=~/notes/lexicon.yaml lexicon install cursor
# the printed entry gains  "env": { "LEXICON_PATH": "/Users/you/notes/lexicon.yaml" }
```

Codex gets an `env = { ... }` line in `[mcp_servers.lexicon]`, Claude Code gets `claude mcp add -e LEXICON_PATH=...`, and the generic snippet shows the same `env` block. Unset variables are left out, so a default install writes no `env` at all.

### Where writing the file is not quite enough

Three clients have a discovery rule this command cannot check for you, so it prints a note after writing. They are not bugs in the config:

- **Codex, `--project`.** A repo-local `.codex/config.toml` is loaded but *disabled* until you mark the project as trusted in Codex. The user-level `~/.codex/config.toml` has no such condition.
- **VS Code, user scope.** VS Code keeps `mcp.json` per profile. The path above is the default profile of VS Code stable; on a custom profile, Insiders, or with `--user-data-dir`, run **MCP: Open User Configuration** in VS Code and paste the entry there. Workspace scope (`./.vscode/mcp.json`, via `--project`) has no such ambiguity and is the more reliable target.
- **Gemini CLI.** If your `settings.json` sets `mcp.allowed`, add `"lexicon"` to that list or the server is skipped.

Claude Desktop's Linux path is best effort (`$XDG_CONFIG_HOME/Claude/`, else `~/.config/Claude/`), because Anthropic documents only the macOS and Windows locations.

No client starts a server it was not running when its config changed on disk, so after `--apply` the command prints a `then:` line naming the step each one needs (a preview prints it as `after --apply:`) (MCP `install_client` returns the same text as `reload`):

| Client | Step |
|---|---|
| Claude Code, Codex, Gemini CLI | Restart it: the config is read when a session starts, so exit a running session and start a new one (`/mcp` then lists `lexicon`) |
| Claude Desktop | Restart it: quit the app completely and reopen |
| Cursor | Reload the window (Developer: Reload Window) or restart Cursor, then check `lexicon` is enabled in Cursor Settings > MCP |
| VS Code | Reload the window (Developer: Reload Window), or start `lexicon` from MCP: List Servers |
| Windsurf | Press refresh in the Cascade MCP panel, or restart Windsurf |

### Running without installing anything

`npx @ashlr/lexicon@latest setup` works, and installs nothing globally. When the CLI notices it is running from an npx cache (a directory npm deletes on its own schedule) it writes `npx -y @ashlr/lexicon@<version> mcp` into each client config instead of an absolute path, so the config keeps working after the cache is cleared. The Claude Code hook gets the same treatment with a wider timeout, because npx adds about a second per prompt. `npm i -g @ashlr/lexicon` and a rerun replaces both with direct paths and makes it instant. `lexicon serve --install` refuses to create a login service from an npx cache at all, since a launchd or systemd unit pointing into one would crash-loop. Claude Code's plugin cache (`~/.claude/plugins/cache/<marketplace>/lexicon/<version>/`, where the plugin's MCP server runs) counts as a cache too: each plugin update moves to a new version directory, so `install_client` or `setup_lexicon` called from a plugin session writes the same pinned `npx` command rather than a path into it.

### Uninstalling

`lexicon uninstall <client>` takes back out what `lexicon install <client> --apply` wrote, with the same `--scope`, `--project` and `--home` meaning, and `--dry-run` prints what would go without writing anything:

```bash
lexicon uninstall cursor --dry-run   # would remove mcpServers.lexicon from ~/.cursor/mcp.json
lexicon uninstall cursor
lexicon uninstall claude             # claude mcp remove, then the hooks in settings.json
```

Only entries the install wrote are removed: a `lexicon` server whose launch is `node <dir>/plugin/mcp-server.mjs`, `node <dir>/dist/mcp/server.js` or `npx -y @ashlr/lexicon[@<version>] mcp`, and the hook commands `lexicon install claude` writes. A server of your own that happens to be called `lexicon`, and every other server, hook, key and comment in the file, is left as it is (a JSON or JSONC file keeps its formatting byte for byte outside the removed entry). For Codex the `[mcp_servers.lexicon]` table and its sub-tables go. For Claude Code it checks the registration with `claude mcp get lexicon` before running `claude mcp remove --scope <scope> lexicon`, and, when the plugin is installed, says that the plugin still runs lexicon and names `claude plugin uninstall`. `--json` prints `{ ok, client, scope, dryRun, changes, output }`.

## Any MCP client

Anything that speaks MCP over stdio can be pointed at the server directly, with no
`lexicon install` step:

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

`lexicon-mcp` is on your PATH after `npm i -g @ashlr/lexicon`. From a checkout, use
`"command": "node"` with `"args": ["/path/to/lexicon/plugin/mcp-server.mjs"]` instead;
the bundle runs without a build. The same JSON is in
[examples/mcp-config.json](../examples/mcp-config.json).

[MCP.md](MCP.md) documents what the server answers once it is running: the twenty-one
tools, the three resources and the two prompts.

## ChatGPT, Claude.ai, Grok and other browser chats

You cannot patch their recognizer. Two things work: the [browser extension](EXTENSION.md) fixes the text composer before you hit send, and pasting the export into custom instructions or memory lets the model correct itself.

```bash
lexicon export claude-md | pbcopy
```

## Everything else on your desktop

Hooks and MCP only reach agents that support them. Everything else goes through one of these.

| Surface | What to use |
|---|---|
| Shortcuts, Raycast, scripts, your own app | `lexicon serve`: a local HTTP API on `127.0.0.1:41733` with a bearer token. See [LOCAL-API.md](LOCAL-API.md) |
| Local dictation without a dictation app | `lexicon voice`: ffmpeg records, whisper.cpp transcribes with your canonicals as prompt hints, the lexicon corrects. See [VOICE.md](VOICE.md) |
| Any text field, any app | `lexicon daemon --once` on a shortcut, plus `--paste` on macOS. See [DAEMON.md](DAEMON.md) |
| Any app, any dictation tool, macOS | [LexiconBar](MACOS-APP.md) fixes dictated text in the focused field via Accessibility, and shows a bubble you can undo |
| Any app, any dictation tool, Windows | [The tray app](WINDOWS-APP.md) does the same through UI Automation. Built and unit-tested, never run on Windows: read that page before trusting it |
| Your dictation app's own dictionary | `lexicon export <format>`. See [EXPORTS.md](EXPORTS.md) |

Start the pieces you want once:

```bash
lexicon serve --install          # local API at login (launchd, a systemd user unit, or a Scheduled Task)
lexicon serve --show             # URL and token to paste into the extension options
lexicon voice --list-devices     # pick a microphone, then bind: lexicon voice --toggle --paste (macOS; --copy elsewhere)
npm run build:extension          # then Load unpacked: extension/dist
scripts/build-macos-app.sh       # apps/macos/build/LexiconBar.app (hotkey, clipboard, voice, API)
```

The voice path is deliberately minimal. Wispr Flow and Superwhisper remain nicer dictation apps; use them and export your lexicon into their dictionaries. `lexicon voice` is for people who want a fully local path with no accounts.

## See also

- [MCP.md](MCP.md) documents the tools, resources and prompts the server you just registered exposes.
- [TRUST.md](TRUST.md) explains why a repo's `.lexicon.yaml` stays off until you approve it.
- [GROWING.md](GROWING.md) is what to do once it works: filling the lexicon without typing it.

Back to [the docs index](README.md).
