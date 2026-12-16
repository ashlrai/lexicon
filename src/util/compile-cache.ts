/**
 * Node's on-disk compile cache for the lexicon's own entry points (the plugin
 * hook stub and the `lexicon` CLI). Every run starts a fresh `node`, and
 * compiling the bundles it loads (zod, yaml, commander and the core, about
 * 1.7 MB for `lexicon list`) is most of a short command's CPU time.
 * `module.enableCompileCache` (Node >= 22.1) keeps V8's compiled code on disk,
 * but only for modules loaded after the call, so callers enable it before
 * dynamically importing the heavy code. On older Node the call is absent and
 * everything runs uncached.
 *
 * The cache lives beside the global lexicon (`<dir>/node-compile-cache`, the
 * directory parse-cache.json, index-cache.json and hits.json already use), so
 * it belongs to the user and follows LEXICON_PATH / XDG_CONFIG_HOME. It is
 * never Node's default under the shared temp directory, where another local
 * user could plant entries. NODE_DISABLE_COMPILE_CACHE=1 turns it off (Node's
 * own switch). Any failure is ignored: slower, never broken.
 */
import { existsSync } from 'node:fs';
import nodeModule from 'node:module';
import path from 'node:path';
import { globalLexiconPath } from './xdg.js';

/** Directory name of the compile cache, beside the global lexicon. */
export const COMPILE_CACHE_DIR_NAME = 'node-compile-cache';

export interface CompileCacheOptions {
  /**
   * Only enable the cache when the global lexicon's directory already exists.
   * The CLI sets this so `lexicon --help` or `lexicon path` on a fresh machine
   * never creates ~/.config/lexicon before `lexicon init` does.
   */
  onlyIfDirExists?: boolean;
}

/** Turn on Node's compile cache beside the global lexicon. Never throws. */
export function enableCompileCache(opts: CompileCacheOptions = {}): void {
  try {
    const enable = (nodeModule as { enableCompileCache?: (dir?: string) => unknown }).enableCompileCache;
    if (typeof enable !== 'function') return;
    const dir = path.dirname(path.resolve(globalLexiconPath()));
    if (opts.onlyIfDirExists && !existsSync(dir)) return;
    enable(path.join(dir, COMPILE_CACHE_DIR_NAME));
  } catch {
    // no cache: slower, never broken
  }
}
