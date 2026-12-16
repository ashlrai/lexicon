/** Resolve after `ms` milliseconds. Dependency-free, like the rest of `src/util/`. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
