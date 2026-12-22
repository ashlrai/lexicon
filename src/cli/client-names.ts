/**
 * Client and dictation-app names the CLI prints in --help. No other imports:
 * help must not load the installers to list these.
 */

export const INSTALL_CLIENTS = [
  'claude',
  'codex',
  'cursor',
  'windsurf',
  'gemini',
  'claude-desktop',
  'vscode',
  'generic',
] as const;

export type InstallClient = (typeof INSTALL_CLIENTS)[number];

/** Clients `setup` knows how to detect and install (everything but `generic`). */
export const SETUP_CLIENTS = INSTALL_CLIENTS.filter((c): c is Exclude<InstallClient, 'generic'> => c !== 'generic');
export type SetupClient = (typeof SETUP_CLIENTS)[number];

/** Dictation apps `setup` can export for. */
export const SETUP_APPS = ['wispr', 'superwhisper', 'macos', 'none'] as const;
export type SetupApp = (typeof SETUP_APPS)[number];

/**
 * Names people type for a client that are not its lexicon name: the product
 * or CLI name (`claude-code`, `vs code`, `gemini-cli`). Keys are folded by
 * foldClientName.
 */
const CLIENT_ALIASES: Readonly<Record<string, InstallClient>> = {
  claudecode: 'claude', claudecli: 'claude', cc: 'claude',
  claudeapp: 'claude-desktop', desktop: 'claude-desktop',
  code: 'vscode', visualstudiocode: 'vscode', copilot: 'vscode', githubcopilot: 'vscode',
  codexcli: 'codex', openaicodex: 'codex',
  geminicli: 'gemini', cursorai: 'cursor', windsurfide: 'windsurf', codeium: 'windsurf',
};

function foldClientName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Edit distance, capped: only "is it within 2" matters here. */
function withinTwoEdits(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 2) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length]! <= 2;
}

/**
 * The client a near-miss name most likely means (`claude-code` -> claude,
 * `vs-code` -> vscode, `cursr` -> cursor), restricted to `clients`, or
 * undefined when nothing is close. Every "unknown client" refusal (install,
 * uninstall, setup --clients) offers it, so the one-word fix is spelled out.
 */
export function suggestClient(raw: string, clients: readonly string[]): string | undefined {
  const folded = foldClientName(raw);
  if (!folded) return undefined;
  const exact = clients.find((c) => foldClientName(c) === folded);
  if (exact) return exact;
  const alias = CLIENT_ALIASES[folded];
  if (alias && clients.includes(alias)) return alias;
  if (folded.length < 4) return undefined;
  return clients.find((c) => c !== 'generic' && withinTwoEdits(folded, foldClientName(c)));
}
