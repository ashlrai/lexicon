## What

<!-- One or two sentences. Link the issue if there is one. -->

## Why

<!-- Include a short public or redacted example if it helps explain the change. -->

## Verification

<!-- List the commands you ran and their results. See CONTRIBUTING.md for the local CI Gate checks. -->

## Checklist

- [ ] Ran the local CI Gate checks (`npm run typecheck`, `npm run build`, `npm run check:crypto`, `npx vitest run tests/upstream-redaction.test.ts`) and added or updated tests for behavior changes
- [ ] `npm run build:bundle` run and `plugin/` committed if `src/core`, `src/mcp`, `src/hooks`, `src/cli` or a dependency changed
- [ ] `npm run docs:cli` run if a command or flag changed; `npm run check:facts` if a tool, command, format or pack was added
- [ ] `npm run check:links` run if a doc changed or moved; `npm run fresh:check` if a version or release fact moved
- [ ] `docs/CONTRACT.md` and `docs/PUBLIC-API.md` updated if a public signature or core export changed
- [ ] `CHANGELOG.md` has a bullet under `Unreleased`
- [ ] README tables updated if a tool, command, format or client was added
- [ ] No tokens or secrets in the diff, not even fake ones shaped like real ones

## Agent used (optional)

<!-- Helps us learn which coding tools contribute. Leave blank for a fully human PR.
     Examples: Codex, Claude Code, Cursor, GitHub Copilot, Gemini CLI, Grok, Devin, Aider, Windsurf, local model (name it). -->

Agent used:
