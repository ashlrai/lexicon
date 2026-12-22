/**
 * The matcher pieces the store and the CLI reach only when a command matches
 * text or builds an index. One module, so one dynamic `import()` specifier:
 * the bundler turns each distinct specifier into its own chunk, and every
 * extra ESM module costs a fraction of a millisecond to load. `lexicon path`,
 * `list` and `remove` never match, so they skip the stoplist, the phonetic
 * tables and the index code (about 200 KB of the CLI bundle).
 */
export { buildIndex } from './matcher/build.js';
export type { MatcherIndex } from './matcher/build.js';
export { INDEX_FORMAT_VERSION, deserializeIndex, indexKey, serializeIndex } from './matcher/serialize.js';
export { diffSummary, normalizeWithIndex } from './normalize.js';
