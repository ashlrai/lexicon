/**
 * The `--version` / `-v` and `--help` / `-h` answers shared by the lean entry
 * stubs (the npm `lexicon-mcp` bin and the plugin's `mcp-server.mjs` /
 * `hook.mjs`) and the bundles they hand off to. It lives in a leaf module so
 * a flag is answered without loading the server or hook bundle: the stub
 * checks argv before its dynamic import, and `cliFlagOutput` /
 * `hookFlagOutput` in the bundles delegate here, so the answers cannot drift.
 */
import { packageVersion } from './package.js';

/** The usage line `lexicon-mcp --help` prints. */
export const MCP_USAGE = 'Usage: lexicon-mcp [--version] [--help]  (stdio MCP server for the personal lexicon; run it from an MCP client)';

/** The usage line `hook.mjs --help` prints. */
export const HOOK_USAGE =
  'Usage: hook.mjs [--version] [--help]  (Claude Code UserPromptSubmit and SessionStart hook for the personal lexicon; reads the hook JSON on stdin)';

/**
 * The text a version or help flag prints, or undefined for any other argv.
 * `moduleUrl` is the caller's own import.meta.url: the version is read off
 * the package.json found walking up from it (see packageVersion).
 */
export function entryFlagOutput(argv: readonly string[], moduleUrl: string, usage: string): string | undefined {
  if (argv.includes('--version') || argv.includes('-v')) return packageVersion(moduleUrl);
  if (argv.includes('--help') || argv.includes('-h')) return usage;
  return undefined;
}
