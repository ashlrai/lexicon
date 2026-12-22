/**
 * The matcher half of the core that store.ts and `lexicon normalize` import
 * lazily: building, (de)serializing and applying a matcher index. Most
 * callers of store.ts and the CLI's term commands never match text (`lexicon
 * list`, `path`, `remove`, `trust`), and a static import made each of them
 * evaluate the whole matcher graph at startup (the 3400-word stoplist Set,
 * the Unicode property regexes, the metaphone tables): about 4 ms of a 55 ms
 * `lexicon path`.
 *
 * One module rather than an `import()` of each leaf on purpose: every
 * dynamically imported specifier is its own entry to esbuild's code
 * splitting, and one per leaf split the matcher into ten small chunks, which
 * cost `lexicon normalize` more in module loads than the lazy import saved.
 * Keep it to what both importers need, too: a dynamic import keeps every
 * export of its target, so anything added here is also carried by the
 * single-file hook and MCP bundles, whether they use it or not. Import a leaf
 * directly anywhere that is not lazy.
 */
export { buildIndex } from './matcher.js';
export { INDEX_FORMAT_VERSION, deserializeIndex, indexKey, serializeIndex } from './matcher/serialize.js';
export { diffSummary, normalizeWithIndex } from './normalize.js';
