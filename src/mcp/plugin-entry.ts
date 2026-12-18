#!/usr/bin/env node
/**
 * The plugin's MCP entry point (bundled to plugin/mcp-server.mjs): turns on
 * Node's on-disk compile cache, then loads and runs the real server
 * (plugin/mcp-main.mjs, the 2.8 MB bundle of server.ts).
 *
 * The compile cache (src/util/compile-cache.ts) only covers modules loaded
 * after it is enabled, which is why this stub exists and imports the bundle
 * dynamically, exactly as plugin/hook.mjs does for the hook. It keeps the
 * `plugin/mcp-server.mjs` name every client config already points at.
 * Nothing here writes to stdout: that channel belongs to the MCP protocol.
 */
import { enableCompileCache } from '../util/compile-cache.js';
import { errorMessage } from '../util/errors.js';
import { MCP_USAGE, entryFlagOutput } from '../util/flag-output.js';

// A version or help flag is answered from this stub alone (the same text
// run()'s cliFlagOutput gives): the 2.8 MB server bundle is not loaded to
// print a line.
const flagOutput = entryFlagOutput(process.argv.slice(2), import.meta.url, MCP_USAGE);
if (flagOutput !== undefined) {
  process.stdout.write(`${flagOutput}\n`);
  process.exit(0);
}

// Beside an existing lexicon directory only, like the CLI: starting the server
// on a machine with no lexicon yet must not create the user's config directory.
enableCompileCache({ onlyBesideExistingLexiconDir: true });
// A computed specifier, so esbuild leaves the import alone instead of inlining
// the server into this file (which would defeat the point).
const target = new URL('./mcp-main.mjs', import.meta.url).href;

try {
  const loaded = (await import(target)) as { run?: unknown };
  // A bundle from another version can load and still lack `run`: a mismatched
  // install, so it gets the same fix as a missing one.
  if (typeof loaded.run !== 'function') throw new Error(`${target} has no run export`);
  await (loaded.run as (argv: readonly string[]) => Promise<void>)(process.argv.slice(2));
} catch (err) {
  process.stderr.write(
    `lexicon-mcp: ${errorMessage(err)}\n  update the plugin with \`claude plugin update lexicon@ashlrai\` (restart Claude Code after), ` +
      'or for an npm install run `npm install -g @ashlr/lexicon` then `lexicon install claude --apply`\n',
  );
  process.exit(1);
}
