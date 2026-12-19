#!/usr/bin/env node
/**
 * The plugin's hook entry point (bundled to plugin/hook.mjs): turns on Node's
 * on-disk compile cache, then loads and runs the real hook (plugin/hook-main.mjs,
 * the bundle of user-prompt-submit.ts).
 *
 * The compile cache (src/util/compile-cache.ts) only covers modules loaded
 * after it is enabled, which is why this stub exists and imports the bundle
 * dynamically. Any failure there is ignored: the hook must run regardless.
 */
import { enableCompileCache } from '../util/compile-cache.js';
import { errorMessage } from '../util/errors.js';
import { HOOK_USAGE, entryFlagOutput } from '../util/flag-output.js';

// A version or help flag is answered from this stub alone (the same text
// main()'s hookFlagOutput gives): the hook bundle is not loaded to print a
// line. Same flags the npm `lexicon-mcp` bin answers.
const flagOutput = entryFlagOutput(process.argv.slice(2), import.meta.url, HOOK_USAGE);
if (flagOutput !== undefined) {
  process.stdout.write(`${flagOutput}\n`);
  process.exit(0);
}

enableCompileCache();
// A computed specifier, so esbuild leaves the import alone instead of inlining
// the hook into this file (which would defeat the point).
const target = new URL('./hook-main.mjs', import.meta.url).href;

/**
 * What to do when the bundle beside this stub is missing or will not load: the
 * plugin's files are incomplete or from a mismatched version, so update the
 * plugin, or for an npm install reinstall the package and rewrite the hooks.
 */
const BUNDLE_NEXT_STEP =
  'update the plugin with `claude plugin update lexicon@ashlrai` (restart Claude Code after), ' +
  'or for an npm install run `npm install -g @ashlr/lexicon` then `lexicon install claude --apply`';

let hook: { main: () => Promise<void> } | undefined;
try {
  const loaded = (await import(target)) as { main?: unknown };
  // A hook-main.mjs from another version can load and still lack `main`: that
  // is a mismatched bundle too, so it gets the same fix instead of a bare
  // "hook.main is not a function".
  if (typeof loaded.main !== 'function') throw new Error(`${target} has no main export`);
  hook = loaded as { main: () => Promise<void> };
} catch (err) {
  // The hook always exits 0: a missing or broken bundle must not block the prompt.
  process.stderr.write(`lexicon hook: ${errorMessage(err)}\n  ${BUNDLE_NEXT_STEP}\n`);
  process.exitCode = 0;
}
if (hook) {
  try {
    await hook.main();
  } catch (err) {
    process.stderr.write(`lexicon hook: ${errorMessage(err)}\n`);
    process.exitCode = 0;
  }
}
