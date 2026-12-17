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

// Beside an existing lexicon directory only, like the CLI: starting the server
// on a machine with no lexicon yet must not create the user's config directory.
enableCompileCache({ onlyBesideExistingLexiconDir: true });

try {
  const { cliFlagOutput, main } = await import('./server.js');
  const flagOutput = cliFlagOutput(process.argv.slice(2));
  if (flagOutput !== undefined) {
    process.stdout.write(`${flagOutput}\n`);
  } else {
    await main();
  }
} catch (err) {
  process.stderr.write(`lexicon-mcp: ${errorMessage(err)}\n  reinstall with \`npm install -g @ashlr/lexicon\`\n`);
  process.exit(1);
}
