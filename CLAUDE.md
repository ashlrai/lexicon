# @ashlr/lexicon

Personal lexicon for voice-to-agents. Maps canonical spellings (Ashlr.AI) to what
speech-to-text actually writes (Ashler, Ashlar) and rewrites transcripts before an
agent sees them. Not a dictation app. Ground truth for every doc is the code;
`docs/CONTRACT.md` is the module API, `docs/ARCHITECTURE.md` the design.

## Layout
- `src/core/` pure library: `types.ts` (contract), `schema.ts`, `store.ts` (YAML files, project-write trust gate), `trust.ts` (trust.json registry), `matcher.ts` (alias > phonetic > fuzzy; `matching.ts` is the slice store.ts and `normalize` import lazily, so other commands skip it), `normalize.ts`, `suggest.ts`, `learn.ts` (parseCorrection, learnCorrection, suggestCanonicalFor), `stats.ts`, `notes.ts` (the empty-result and skipped-project notes every surface shares), `harvest.ts`, `exporters/` (16 formats), `importers/` (8 formats + auto). `index.ts` is the public core API; lightweight startup metadata exceptions are listed below.
- `src/mcp/shared.ts` lazily imports the core through `loadCore()`. Tools await it through `guarded`; resources and prompts await the server load function. CLI handlers are dynamically imported inside tool handlers. Keep heavy modules out of the static MCP graph.
- `src/mcp/server.ts` stdio MCP server (tools registered through `src/mcp/tools/index.ts`, with handlers in `tools/*.ts`): 21 tools, 3 resources, 2 prompts (`voice-context`, `onboard`). `--version` and `--help` print and exit 0 without starting the server (`cliFlagOutput`). stderr logging only. The `lexicon-mcp` bin is `src/mcp/npm-entry.ts` (dist/mcp/npm-entry.js), a stub that enables the compile cache then imports dist/mcp/server.js, which `npm run build` replaces with an esbuild bundle; `node dist/mcp/server.js` also still runs the server directly.
- `src/hooks/user-prompt-submit.ts` Claude Code hook for `UserPromptSubmit` (injects corrections as additionalContext, flags "it's X not Y" corrections for `learn_correction`, never rewrites the prompt or changes active terms; queues detected corrections in `pending-aliases.yaml` for `lexicon pending` review) and `SessionStart` (injects the claude-md export, capped at 4000 chars). `runHook` dispatches on `hook_event_name`.
- `plugin/mcp-server.mjs` (entry stub: enables Node's compile cache, imports `plugin/mcp-main.mjs`, the server bundle), `plugin/hook.mjs` (the same stub for `plugin/hook-main.mjs`, the hook bundle) committed esbuild bundles. The plugin runs them through `.claude-plugin/plugin.json` (declares the MCP server inline with the bare `${CLAUDE_PLUGIN_ROOT}`) and `hooks/hooks.json`; the repo's own `.mcp.json` runs the server bundle by relative path when the repo is opened as a project. `dist/` stays untracked.
- `src/cli/` commander CLI (bin `lexicon`, 29 commands): `index.ts` answers lone version flags and sends `list`/`stats`/`path`/`export` to the resident daemon first (`src/daemon/fast-client.ts`); `run.ts` handles dispatch and errors; `program.ts` wires commander and dynamically imports handlers in `commands.ts` and `cmd-doctor.ts` (`doctor`; `--fix` lives in `doctor-fix.ts`), `cmd-import.ts`, `cmd-import-guided.ts` (`import --guided`, the vocabulary import wizard), `cmd-install.ts`, `cmd-uninstall.ts`, `cmd-trust.ts`, `cmd-learn.ts`, `cmd-stats.ts`, `cmd-pending.ts` (review queued corrections), `cmd-review.ts` (interactive harvest/review/edit), `cmd-serve.ts` (local HTTP API), `cmd-voice.ts` (whisper.cpp push-to-talk), `cmd-setup.ts` (onboarding wizard; its parts are in `setup/`), `cmd-suggest.ts` (suggestions from history and hits), `cmd-pack.ts` (starter and community packs), `cmd-terms.ts` (`terms` / `terms add`), `cmd-test-select.ts` (map changed files to tests); `prompt.ts` is the readline prompter.
- `src/daemon/clipboard.ts` clipboard watcher (loop and `--once`); `src/daemon/clipboard-backends.ts` pbcopy/wl/xclip/xsel/powershell backends + PATH detection; `src/daemon/expander.ts` the pure expansion core and `src/daemon/expander-server.ts` the opt-in resident expander (`lexicon daemon --expander`, local socket, NDJSON), which also answers the CLI's fast reads (`src/daemon/fast-client.ts`).
- `src/serve/` local HTTP API on 127.0.0.1:41733 (`config.ts` serve.json + bearer token, `server.ts` createServer with 12 endpoints). `src/voice/` ffmpeg + whisper.cpp push-to-talk (`voice.ts` runners, exit codes 0/1/2/3; `history.ts` voice/history.jsonl; `models.ts` Hugging Face download).
- `extension/` Manifest V3 browser extension (`extension/src`, built by `scripts/build-extension.mjs`); `apps/macos/LexiconBar` SwiftPM menu bar app; `packaging/homebrew/lexicon.rb`; `scripts/install.sh` the curl | sh installer; `site/` the demo page; `web/` the Next.js site for lexicon.ashlr.ai (its own `package.json`); `packs/` the starter packs and `registry/` the example community pack registry.
- `skills/`, `commands/`, `hooks/hooks.json`, `.claude-plugin/` make the repo a Claude Code plugin.
- `tests/` vitest, one file per module, `e2e.test.ts` spawns the real CLI/hook/MCP (`npm test` also runs a few `node --test` files, including `test/hook-main-sonar.test.mjs`); `bench/` synthetic and audio benchmarks; `scripts/` bundle, extension, site, macOS app and CLI-docs builders; `docs/CLI.md` is generated.

## Conventions
- ESM, NodeNext: relative imports end in `.js`. No default exports. No `any` in exported signatures.
- Cross-module core imports go through `src/core/index.js`; lightweight startup metadata may import `core/caps.js` and `core/types.js` directly. Dependency-free `src/util/` helpers are imported directly. `src/core/matcher.ts` stays pure (no IO, env or logging).
- New tests go in `tests/*.test.ts` (vitest); vitest also runs the few `src/**/*.test.ts` files colocated with their module and `bench/**/*.test.ts`. Core tests import the module directly; MCP/CLI tests mock `src/core/index.js`. Interactive handlers take a `Prompter` so tests script answers.
- Lexicon files: global `~/.config/lexicon/lexicon.yaml` (override `LEXICON_PATH`), project `.lexicon.yaml` at git root, merged only when trusted (`lexicon trust`). Project wins on collision.
- The hook always exits 0 and stays under 200ms. Stdout is the protocol channel for `mcp` and `hook`; log to stderr.
- No em-dashes in docs or user-facing strings. "Ashlr.AI" (never "Ashlr AI" outside a quoted STT error); "Lexicon" for the product, `lexicon` for the CLI, `@ashlr/lexicon` for the package.

## Rules
- Rebuild the plugin bundle (`npm run build:bundle`) before committing any change under `src/core`, `src/mcp`, `src/hooks`, `src/cli` (the MCP server imports CLI handlers) or a dependency bump, and commit `plugin/`. `npm run check:bundle` fails on drift. The PR gate (`CI Gate`) does not check it; the daily full suite on `main` does, so a skipped rebuild lands on `main`.
- Run `npm run docs:cli` after changing any command or flag so `docs/CLI.md` matches `--help`.
- Update `docs/CONTRACT.md` when a public signature changes; update the README tables when a tool, format or command is added.
- Run `npm run check:facts` after adding a tool, command, format or pack: it derives the real counts from the code and fails on any doc that still states the old one. Only the daily full CI suite runs it, not the PR gate.
- Doc blocks between `<!-- fresh:begin name -->` and `<!-- fresh:end -->` are generated by `npm run fresh:sync` (from `package.json` and the dated CHANGELOG sections); never edit their content by hand. `npm run fresh:check` fails on drift.

## Commands
```bash
npm run build          # tsc -> dist/, then esbuild bundles dist/cli/run.js and dist/mcp/server.js (scripts/build-cli-bundle.mjs)
npm run build:bundle   # esbuild -> plugin/mcp-server.mjs + plugin/mcp-main.mjs + plugin/hook.mjs + plugin/hook-main.mjs
npm run check:bundle   # rebuild and git diff --exit-code plugin/ (daily CI)
npm test               # vitest, everything (LEXICON_SKIP_E2E=1 to skip the subprocess journeys)
npm run test:e2e       # only tests/e2e.test.ts
npm run typecheck      # tsc --noEmit (package, extension and site)
npm run lint           # package TypeScript check
npm run bench          # accuracy benchmark, see bench/README.md
npm run docs:cli       # regenerate docs/CLI.md
npm run fresh:sync     # regenerate fresh:-marked doc blocks from package.json + CHANGELOG
npm run fresh:check    # fail on stale fresh: blocks
npm run bench:audio    # TTS-audio benchmark through whisper.cpp
npm run build:extension  # extension/dist + dist-firefox + zips
npm run build:site     # site/dist (demo page + install.sh)
node dist/mcp/server.js   # manual stdio check
```
