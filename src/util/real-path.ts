/**
 * Resolving a path to the physical file it names. Dependency-free apart from
 * Node built-ins: `src/util/` is the bottom of the import graph.
 *
 * Paths are compared by their real location in several places (the trust
 * registry and hits.json key a project file by it, the atomic writer and the
 * file lock act on it, `lexicon export --out` refuses to overwrite the lexicon
 * through it, and the bin entry points check whether they are the module that
 * was run). These are the one implementation of each resolution rule.
 */
import { promises as fs, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * `p` made absolute with symlinks resolved when it exists (macOS /var vs
 * /private/var), else just made absolute. A dangling link is left as it is
 * rather than having its destination invented here.
 */
export async function realPathOrResolved(p: string): Promise<string> {
  const resolved = path.resolve(p);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

/**
 * `p` made absolute with its nearest existing ancestor resolved through links
 * and the missing rest kept as given. The answer does not change when the
 * missing directories and file are created later, and a path that does not
 * exist yet reached through a symlinked directory still compares equal to the
 * real one. A dangling file link keeps its own name.
 */
export async function realPathOfNearestExisting(p: string): Promise<string> {
  const abs = path.resolve(p);
  let candidate = abs;
  const suffix: string[] = [];
  for (;;) {
    try {
      return path.join(await fs.realpath(candidate), ...suffix);
    } catch {
      const parent = path.dirname(candidate);
      if (parent === candidate) return abs;
      suffix.unshift(path.basename(candidate));
      candidate = parent;
    }
  }
}

/**
 * True when the script Node was started with (`process.argv[1]`) is the module
 * at `moduleUrl` (the caller's `import.meta.url`). Both sides are resolved
 * through links, so a `bin` symlink still matches the module it points at.
 */
export function isMainModule(moduleUrl: string, entry: string | undefined = process.argv[1]): boolean {
  if (!entry) return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
