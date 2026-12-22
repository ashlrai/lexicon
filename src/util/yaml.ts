/**
 * yaml loads on demand: it is ~1 MB of module code that the prompt hook's warm
 * path and most commands never need. The `default` fallback is load-bearing:
 * yaml is CommonJS, and in the esbuild CLI bundle its dynamic import resolves
 * to a chunk that exports only `default`, so `parse` read straight off the
 * namespace is undefined.
 */
export function loadYaml(): Promise<typeof import('yaml')> {
  return import('yaml').then((mod) => mod.default ?? (mod as unknown as typeof import('yaml')));
}
