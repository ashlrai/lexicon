#!/usr/bin/env node
/**
 * The npm `lexicon-mcp` bin: turns on Node's on-disk compile cache, then
 * loads and runs the real server (dist/mcp/server.js, the esbuild bundle of
 * this directory's server.ts that scripts/build-cli-bundle.mjs writes over
 * tsc's output).
 *
 * The compile cache (src/util/compile-cache.ts) only covers modules loaded
 * after it is enabled, which is why this stub exists and imports the server
 * dynamically, exactly as src/cli/index.ts does for the CLI. Nothing here
 * writes to stdout except --version / --help: that channel belongs to the
 * MCP protocol.
 */
import { enableCompileCache } from '../util/compile-cache.js';
import { errorMessage } from '../util/errors.js';
import { MCP_USAGE, entryFlagOutput } from '../util/flag-output.js';

// A version or help flag is answered from this stub alone (the answer is the
// same one server.ts's cliFlagOutput gives): the 2 MB server bundle is not
// loaded to print a line.
const flagOutput = entryFlagOutput(process.argv.slice(2), import.meta.url, MCP_USAGE);
if (flagOutput !== undefined) {
  process.stdout.write(`${flagOutput}\n`);
  process.exit(0);
}

// Beside an existing lexicon directory only, like the CLI: starting the server
// on a machine with no lexicon yet must not create the user's config directory.
enableCompileCache({ onlyBesideExistingLexiconDir: true });

try {
  const { main } = await import('./server.js');
  await main();
} catch (err) {
  process.stderr.write(`lexicon-mcp: ${errorMessage(err)}\n  reinstall with \`npm install -g @ashlr/lexicon\`\n`);
  process.exit(1);
}
