/**
 * Node's on-disk compile cache for the entry points that start a fresh `node`
 * per use: the prompt hook (plugin/hook.mjs) and the `lexicon` CLI.
 *
 * `module.enableCompileCache` (Node >= 22.1) keeps V8's compiled code on disk,
 * but only for modules loaded after the call, so an entry point calls this
 * first and then imports the rest dynamically. On older Node the call is
 * absent and everything runs uncached.
 *
 * The cache lives beside the global lexicon (`<dir>/node-compile-cache`, the
 * directory parse-cache.json, index-cache.json and hits.json already use), so
 * it belongs to the user and follows LEXICON_PATH / XDG_CONFIG_HOME. It is
 * never Node's default under the shared temp directory, where another local
 * user could plant entries. NODE_DISABLE_COMPILE_CACHE=1 turns it off (Node's
 * own switch). Any failure here is ignored: slower, never broken.
 */
import { existsSync } from 'node:fs';
import nodeModule from 'node:module';
import path from 'node:path';
import { globalLexiconPath } from './xdg.js';

/** Directory name of the compile cache, beside the global lexicon. */
const COMPILE_CACHE_DIR_NAME = 'node-compile-cache';

/**
 * `createLexiconDir: false` leaves a machine with no lexicon directory
 * untouched, so `lexicon --help` on a fresh install writes nothing.
 */
export function enableCompileCache({ createLexiconDir }: { createLexiconDir: boolean }): void {
  try {
    const enable = (nodeModule as { enableCompileCache?: (dir?: string) => unknown }).enableCompileCache;
    if (typeof enable !== 'function') return;
    const lexiconDir = path.dirname(path.resolve(globalLexiconPath()));
    if (!createLexiconDir && !existsSync(lexiconDir)) return;
    enable(path.join(lexiconDir, COMPILE_CACHE_DIR_NAME));
  } catch {
    // no cache: slower, never broken
  }
}
