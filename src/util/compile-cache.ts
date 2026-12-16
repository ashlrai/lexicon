/**
 * Node's on-disk compile cache for the two entry points a user starts over and
 * over: the prompt hook (plugin/hook.mjs) and the `lexicon` CLI.
 *
 * Each run is a fresh `node` that used to recompile the same bundle: 20 to
 * 30 ms of every prompt for the hook, about 45 ms of every `lexicon` command
 * (1.8 MB of chunks, zod and yaml among them). `module.enableCompileCache`
 * (Node >= 22.1) keeps V8's compiled code on disk, but only for modules loaded
 * after the call, so both entry points call this first and import the rest
 * dynamically. On older Node the call is absent and the run is uncached.
 *
 * The cache lives beside the global lexicon (`<dir>/node-compile-cache`, the
 * directory parse-cache.json, index-cache.json and hits.json already use), so
 * it belongs to the user and follows LEXICON_PATH / XDG_CONFIG_HOME. It is
 * never Node's default under the shared temp directory, where another local
 * user could plant entries. NODE_DISABLE_COMPILE_CACHE=1 turns it off (Node's
 * own switch). Any failure here is ignored: a run without the cache is slower,
 * never broken.
 */
import { existsSync } from 'node:fs';
import nodeModule from 'node:module';
import path from 'node:path';
import { globalLexiconPath } from './xdg.js';

/** Directory name of the compile cache, beside the global lexicon. */
export const COMPILE_CACHE_DIR_NAME = 'node-compile-cache';

/**
 * Turn the cache on for every module loaded from here on. With
 * `onlyBesideExistingLexiconDir` a missing lexicon directory is left missing
 * (no cache): `lexicon path` or `--help` on a fresh machine must not create
 * the user's config directory as a side effect.
 */
export function enableCompileCache(opts: { onlyBesideExistingLexiconDir?: boolean } = {}): void {
  try {
    const enable = (nodeModule as { enableCompileCache?: (dir?: string) => unknown }).enableCompileCache;
    if (typeof enable !== 'function') return;
    const lexiconDir = path.dirname(path.resolve(globalLexiconPath()));
    if (opts.onlyBesideExistingLexiconDir && !existsSync(lexiconDir)) return;
    enable(path.join(lexiconDir, COMPILE_CACHE_DIR_NAME));
  } catch {
    // no cache: slower, never broken
  }
}
