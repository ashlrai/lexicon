#!/usr/bin/env node
/**
 * `lexicon` CLI. A lone --version / -V / -v is answered here, before commander
 * or the lexicon core load. Read commands try the resident daemon first;
 * fallback and all other commands use ./run.ts, loaded through Node's compile
 * cache (it only covers modules imported after it is enabled, hence the
 * dynamic imports below).
 *
 * compile-cache.ts is the only static import: it must run before anything
 * else, so its small graph is all the cache can never cover. Everything else
 * loads dynamically behind it, which also keeps the fast-read transport
 * (node:net and friends) out of commands that cannot use it.
 */
import { enableCompileCache } from '../util/compile-cache.js';
import type { FastReadResult } from '../daemon/fast-client.js';

const args = process.argv.slice(2);

if (args.length === 1 && (args[0] === '--version' || args[0] === '-V' || args[0] === '-v')) {
  const { packageVersion } = await import('../util/package.js');
  process.stdout.write(`${packageVersion(import.meta.url)}\n`);
  process.exit(0);
}

// A dry run promises to write nothing, and the cache is a write.
if (!args.includes('--dry-run')) enableCompileCache({ onlyBesideExistingLexiconDir: true });

const { jsonInvocation } = await import('./json-output.js');
const { isFastRead } = await import('../daemon/fast-read.js');
let result: FastReadResult | undefined;
if (jsonInvocation(args).version === undefined && isFastRead(args)) {
  const { tryFastRead } = await import('../daemon/fast-client.js');
  result = await tryFastRead(args);
}
if (result) {
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') process.exit(0);
    throw err;
  });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
} else {
  await import('./run.js');
}
