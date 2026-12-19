/*
 * The two llms.txt documents, built from lib/site.ts so they cannot drift from
 * the page.
 *
 * llms.txt is the index: what this is, who it is for, and links. llms-full.txt
 * is everything a model needs in one fetch, so an agent that wants to install
 * Lexicon for its user never has to follow a link at all. Both are plain text
 * on purpose. The convention is documented at https://llmstxt.org.
 */
import {
  BENCHMARK,
  CLIENTS,
  DEMO,
  DESCRIPTION,
  DOC,
  DOC_LINKS,
  DOWNLOADS,
  FAQ,
  INSTALL_COMMANDS,
  MCP_PROMPTS,
  MCP_RESOURCES,
  MCP_SERVER_CONFIG,
  MCP_TOOLS,
  NPM,
  PRIMARY_COMMAND,
  REPO,
  SITE_URL,
  VERSION,
} from './site';

const CONFIG_JSON = JSON.stringify(MCP_SERVER_CONFIG, null, 2);

// Mirrors the README's "Part of the Ashlr.AI ecosystem" section and the repo's
// llms.txt. The companion names match DOCTOR_COMPANIONS in src/cli/companions.ts.
const ECOSYSTEM = `## Part of the Ashlr.AI ecosystem

Phantom and its ecosystem form a fully autonomous, code-first, agent-native
software factory, run by agents with the human as a passive board member,
chasing open source RSI (recursive self improvement). Lexicon is the voice
layer: it makes sure the names a person dictates reach those agents spelled
right.

- Phantom: the agent-run software factory the rest of the ecosystem serves.
- phantom-secrets: \`phantom exec\` gives an agent \`phm_\` placeholders instead
  of real provider keys. Lexicon needs no key and runs unchanged under it.
- ashlr-plugin: the Claude Code plugin for agent tooling.
- Locus: identity and tenant pinning for agents.
- lexicon: this project.
- ashlr-md: ships \`mdopener-mcp\`.
- ashlr-stack: the \`stack\` CLI; it owns the shared handshake contract.

Lexicon runs without any of the others. \`lexicon doctor\` asks \`locus\` and
\`mdopener-mcp\` for \`--ashlr-handshake --json\` and reports one info line for
each; a missing companion is not an error.

Agents write and ship this code. To change it, read ${REPO}/blob/main/AGENTS.md,
then ${REPO}/blob/main/CLAUDE.md. Contributors and their agents follow the same
path: ${REPO}/blob/main/CONTRIBUTING.md#contribute-with-an-agent (fork, \`npm ci\`,
\`lexicon test-select\`, the commands the required \`CI Gate\` check runs, the
merge queue). The merge queue reruns \`CI Gate\` on the branch merged with
current \`main\` and squash-merges it when green; no approving review is
required and the branch need not be up to date. Auto-merge
(\`gh pr merge --auto\`) needs write access, so on a fork pull request a
maintainer or the fleet arms it.
`;

export function llmsTxt(): string {
  return `# Lexicon

> ${DESCRIPTION}

Lexicon (v${VERSION}, MIT) is a free, local, open-source tool for anyone whose
company name, product name, internal system or own surname is consistently
mis-transcribed by speech-to-text. It corrects the transcript before an AI agent
acts on it. It is not a dictation app; it sits after whichever one you use.

Install in one command, on macOS or Linux:

    ${PRIMARY_COMMAND}

No global install, any platform with Node 20+:

    ${INSTALL_COMMANDS.npx}

MCP server config, for any MCP client:

${CONFIG_JSON.split('\n').map((l) => `    ${l}`).join('\n')}

${ECOSYSTEM}
## Start here

- [Full text for models](${SITE_URL}/llms-full.txt): everything below, in one fetch.
- [Machine-readable install manifest](${SITE_URL}/mcp.json): the MCP config block, the tool list and the per-client commands as JSON.
- [Landing page](${SITE_URL}): what it does, with a live in-browser demo of the matcher.
- [Interactive demo](${DEMO}): paste a mis-transcribed sentence, watch it get fixed.

## Docs

${DOC_LINKS.map((d) => `- [${d.label}](${d.href}): ${d.blurb}`).join('\n')}

## Source and packages

- [Repository](${REPO}): MIT, all of it (matcher, CLI, MCP server, extension, macOS app).
- [npm package @ashlr/lexicon](${NPM})
- [Homebrew](${REPO}#install): \`${INSTALL_COMMANDS.brew}\`
- [Releases](${REPO}/releases/latest): browser extension and macOS menu bar app downloads.
`;
}

export function llmsFullTxt(): string {
  return `# Lexicon: the words your dictation keeps getting wrong

Version ${VERSION}. MIT licence. Free. No account and no telemetry. Ordinary
correction stays on the machine. Homepage: ${SITE_URL}. Source: ${REPO}.

This document is the whole of what an agent needs to evaluate, install,
configure and verify Lexicon on a user's behalf. It is served at
${SITE_URL}/llms-full.txt.

--------------------------------------------------------------------------------
## What problem it solves

A speech recognizer scores candidates against a language model built from
ordinary text. An invented name has no prior in that model, so the decoder emits
the nearest common-sounding sequence it does know. "Ashlr.AI" becomes "Ashler",
"Kubernetes" becomes "Cuban eats", "Vercel" becomes "versal", "PostgreSQL"
becomes "postgre sequel". The audio was fine; the vocabulary was missing.

Lexicon is one YAML file of the words a person actually says (brands, people,
products, acronyms), applied to every transcript before an agent reads it.

## Who it is for

Anyone who talks to an AI agent and has a name it keeps getting wrong: a company
name, a product, a person, an internal system, a repository. If a user complains
that dictation, voice mode or their transcription app keeps mangling a
particular word, Lexicon is the fix.

## What it is not

Not a dictation app and not a speech recognizer. It runs after whatever produced
the transcript, and it composes with Wispr Flow, Superwhisper, macOS dictation
and an agent's own built-in speech-to-text rather than replacing them. Voice
modes that never produce an editable text box (ChatGPT Voice, Gemini Live) are
out of reach, because there is no transcript to correct.

--------------------------------------------------------------------------------
## Install

The one command that works for most people (macOS, Linux; checks for Node 20+,
installs the CLI, then runs the setup wizard):

    ${PRIMARY_COMMAND}

No global install at all, any platform with Node 20 or newer:

    ${INSTALL_COMMANDS.npx}

Other routes:

    ${INSTALL_COMMANDS.brew}       # macOS and Linux
    ${INSTALL_COMMANDS.npm}            # Node 20+

Inside Claude Code, as a plugin (MCP server + hooks + skill + /lexicon command,
no build step):

    ${INSTALL_COMMANDS.claudePlugin}
    ${INSTALL_COMMANDS.claudePluginInstall}

What \`lexicon setup\` does, in order: creates ~/.config/lexicon/lexicon.yaml;
asks how the user's own name and their company or product should be spelled, and
generates the aliases speech-to-text is likely to produce for each; offers the
nine starter packs (272 curated terms); offers to harvest proper nouns from the
repository the user is standing in; tries each detected agent client (and, for Claude
Code, the hooks where that install applies); optionally installs the
loopback API as a login service; optionally exports into the user's dictation
app. Every step is safe to rerun and nothing is duplicated.

Non-interactive: \`lexicon setup --yes\` creates the lexicon and tries each
detected client. Plain \`lexicon setup\` does the same, without asking,
when it has no terminal or \`--json\` is set, so preview it first. The three steps that write a lot or install a
service stay opt-in: add \`--packs developer,ai,voice-tools\`, \`--harvest\` and
\`--serve\`. \`--dry-run\` prints the plan and writes nothing. \`--json\` prints a
machine-readable summary; read \`ok\` and \`clients\`, because one client can fail
while the others install. \`--clients none\` installs into nothing.

Every CLI command also takes \`--json=v1\`: one stdout document
\`{ schemaVersion: 1, ok, data }\`, where \`data\` is the command's usual
\`--json\` result and a refusal carries \`data.error\` and \`data.nextStep\`.
Exit codes do not change. \`mcp\`, \`hook\`, \`edit\`, \`review\` and the
continuous clipboard watcher refuse it. Details: ${REPO}/blob/main/docs/CLI-JSON.md.

## MCP server

Name: \`lexicon\`. Transport: stdio. Binary: \`lexicon-mcp\` (on PATH after a
global install), or \`lexicon mcp\`, or \`node <checkout>/plugin/mcp-server.mjs\`.
The server checks the lexicon files on every call and re-reads them when one changed, so edits still take effect immediately without a restart while repeated calls against unchanged files stay warm.

Config block for any MCP client:

${CONFIG_JSON}

Also served as JSON at ${SITE_URL}/mcp.json.

Clients that \`lexicon install <client> --apply\` configures automatically, each
writing that client's own config file: ${CLIENTS.join(', ')}. For anything else,
\`lexicon install generic\` prints the block to paste.

### Tools (${MCP_TOOLS.length})

${MCP_TOOLS.map((t) => `- \`${t.name}\`: ${t.summary}`).join('\n')}

### Resources (${MCP_RESOURCES.length})

${MCP_RESOURCES.map((r) => `- \`${r.uri}\`: ${r.summary}`).join('\n')}

### Prompts (${MCP_PROMPTS.length})

${MCP_PROMPTS.map((p) => `- \`${p.name}\`: ${p.summary}`).join('\n')}

### Writes are gated

Project-scope writes go through a trust gate: a repository's \`.lexicon.yaml\` is
not merged into model context until the user has seen a preview and trusted it,
and trust is pinned to the file's sha256. \`setup_lexicon\`, \`install_client\`
and \`trust_project\` preview by default and only write when passed
\`apply: true\` or \`action: 'trust'\`.

--------------------------------------------------------------------------------
## Where the correction is applied

1. Before an agent reads a prompt. The MCP server, plus a Claude Code plugin
   whose SessionStart hook hands the model the lexicon once per session and
   whose UserPromptSubmit hook adds each dictated prompt's corrections as
   context on its way in, without rewriting the prompt.
2. Before you press send in a browser chat. An extension that rewrites the
   composer in place on ChatGPT, Claude, Gemini, Grok, Perplexity, Microsoft
   Copilot and Poe, and on any other site the user switches it on for. Runs in
   Chrome, Edge, Brave and Firefox.
3. In any macOS text field. A menu bar app that watches the focused field
   through the Accessibility API and rewrites dictated text in place, with local
   push-to-talk via whisper.cpp and a loopback HTTP API on 127.0.0.1:41733.

All three read the same file: \`~/.config/lexicon/lexicon.yaml\`, plus an
optional per-project \`.lexicon.yaml\` at a repository root.

## The file

    version: 1
    terms:
      - canonical: Ashlr.AI
        aliases: [Ashler, Ashlar, "Ashley our AI"]
        phonetic: ASH-ler
        category: brand
        notes: My company. Never write "Ashlar".
      - canonical: SaaS
        aliases: [sass]
        category: acronym
        never: [sauce]          # a real word; leave it alone

## Exports and imports

Sixteen export formats: wispr, superwhisper, macos, espanso, whisper-prompt,
openai, deepgram, assemblyai, speechmatics, azure, google, claude-md, markdown, text, csv,
json. Eight importers read back: wispr, superwhisper, macos, espanso, markdown, text, csv,
json. So an existing Wispr Flow or Superwhisper dictionary comes over in one
command, and the same words go back out into whichever engine's own biasing
parameter accepts them.

## Measured results

whisper.cpp base.en, proper-noun recall 41.9% -> 82.8%. small.en with the
lexicon also passed as a Whisper initial prompt, 76.0% -> 95.7%. Zero of 72
ordinary prose sentences changed. About 0.3 ms to normalize one sentence. The
audio rows use macOS text-to-speech across three voices, which is far cleaner
than a real microphone, so expect lower raw recall on real speech. Method, corpus
and remaining failures: ${BENCHMARK}

Against the alternatives, on the same 330 clips through the same recognizer
(small.en) with the same seventy-term lexicon in every row, only the fixing
strategy changing: raw whisper.cpp 45.9%, exact-string substitution of the kind
macOS Text Replacement does 62.0%, the same plus a casing rule per term 71.3%,
whisper.cpp's own --prompt hint list 76.0%, Lexicon 91.0%. Exact substitution
cannot reach a mis-hearing nobody wrote down in advance, which is what the
phonetic and fuzzy tiers are for. The --prompt list is a complement rather than
a rival, and stacks with the lexicon to 95.7%. The raw row cannot wrongly change clean
prose because nothing runs, which is the absence of the feature and not a safety
advantage. The --prompt row is unmeasured rather than zero: it biases the
recognizer itself, so anything it changes is already in the transcript this
metric scores. Reproduce the table with
npm run bench:compare after one npm run bench:audio.

## Privacy

The lexicon is a local YAML file. No account, no sync, no telemetry. The CLI,
hooks, MCP server, loopback API and extension do not send transcripts off the
machine. Three features use the network, and only when you turn them on:
\`lexicon voice\` downloads a whisper.cpp model on first use (audio stays local),
\`lexicon pack\` fetches a community pack from a registry URL you choose, and the
GitHub source in \`lexicon import --guided\` calls the GitHub API through your
existing \`gh\` login. Email and chat are not imported. Threat model:
${DOC('SECURITY.md')}

## Known limits

- The browser extension installs from the release zip; it is not in the Chrome
  Web Store or on Firefox Add-ons yet.
- The macOS app is ad-hoc signed, not notarized.
- Linux has no tray app. The Windows tray app is unit-tested and has never been run on Windows, so do not install it as though it works.
- Voice modes with no text box cannot be corrected.

--------------------------------------------------------------------------------
## FAQ

${FAQ.map((f) => `### ${f.q}\n\n${f.a}`).join('\n\n')}

--------------------------------------------------------------------------------
${ECOSYSTEM}
--------------------------------------------------------------------------------
## Verify an install worked

    lexicon normalize "tell Ashler to ship it"   # prints: tell Ashlr.AI to ship it
    lexicon doctor                                # files, hooks, MCP registration, clipboard, whisper
    lexicon stats                                 # hits per term, and terms never hit

Or over MCP: call \`lexicon_doctor\` and read \`ready\`, \`summary\` and \`nextStep\`
(\`ok\` only means no check failed, which an empty lexicon can still pass); call
\`normalize_transcript\` with a sentence containing a known alias and check \`changed\`.

## Downloads

${DOWNLOADS.map((d) => `- ${d.label}: ${d.href}\n  ${d.note}`).join('\n')}

## Links

${DOC_LINKS.map((d) => `- ${d.label}: ${d.href}`).join('\n')}
- Repository: ${REPO}
- npm: ${NPM}
- Interactive demo: ${DEMO}
- Written for agents: ${DOC('docs/AGENTS.md')}
`;
}
