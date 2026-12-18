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

try {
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
} catch (err) {
  // Reaching here means the program could not start at all: a missing chunk in
  // a broken install, or a module that threw while loading. Without this catch
  // the rejection was unhandled and Node printed the whole stack. Same house
  // style as every other failure: the message, what to do, a stack only under
  // --debug or LEXICON_DEBUG=1.
  const message = err instanceof Error ? err.message : String(err);
  let shown = message;
  try {
    const { sanitizeForDisplayMax } = await import('../core/sanitize.js');
    shown = sanitizeForDisplayMax(message, 4096);
  } catch {
    // Even the sanitizer cannot load: drop control characters inline.
    shown = message.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ' ');
  }
  process.stderr.write(`lexicon: ${shown}\n`);
  process.stderr.write(
    'lexicon: lexicon could not start; run it again with --debug for the stack trace, ' +
      'and if it names a missing file reinstall it (npm i -g @ashlr/lexicon)\n',
  );
  const end = args.indexOf('--');
  if (err instanceof Error && err.stack && (process.env.LEXICON_DEBUG === '1' || (end === -1 ? args : args.slice(0, end)).includes('--debug'))) {
    process.stderr.write(`${err.stack}\n`);
  }
  process.exitCode = 1;
}
