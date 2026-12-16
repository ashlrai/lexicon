#!/usr/bin/env node
/**
 * `lexicon` CLI. A lone --version / -V / -v is answered here, before commander
 * or the lexicon core load. Read commands try the resident daemon first;
 * fallback and all other commands use ./run.ts.
 *
 * Everything heavy is imported dynamically after the compile cache is on:
 * compiling about 1.7 MB of bundled zod, yaml, commander and core code was
 * most of the CPU time of a short command such as `lexicon list` or
 * `lexicon normalize`.
 */
import { enableCompileCache } from '../util/compile-cache.js';
import { packageVersion } from '../util/package.js';
import { jsonInvocation } from './json-output.js';

const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === '--version' || args[0] === '-V' || args[0] === '-v')) {
  process.stdout.write(`${packageVersion(import.meta.url)}\n`);
  process.exit(0);
}

// A --dry-run promises to write nothing, and the cache is a write: skip it.
if (!args.includes('--dry-run')) enableCompileCache({ onlyIfDirExists: true });

const { isFastRead, tryFastRead } = await import('../daemon/fast-client.js');
const result = jsonInvocation(args).version === undefined && isFastRead(args) ? await tryFastRead(args) : undefined;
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
