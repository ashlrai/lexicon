/**
 * Finding this package's own root and version at runtime.
 *
 * Everything that reports a version (`lexicon --version`, the doctor, the MCP
 * server's initialize, the local API's /health) needs the same answer, and the
 * answer depends on where the caller is running from: `dist/cli/index.js` and
 * `src/mcp/server.ts` sit two levels below package.json, while the
 * self-contained `plugin/*.mjs` bundles sit one level below it. Walking up
 * until a package.json *named* `@ashlr/lexicon` turns up covers all of them --
 * and the name check keeps an unrelated package.json further up (a user's own
 * project, when this package is vendored) from being picked instead.
 *
 * Callers pass their own `import.meta.url`, because that is what determines
 * where the walk starts.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// record.ts, not json.ts: reading the version must not load the JSON config writers.
import { isRecord } from './record.js';

export const PACKAGE_NAME = '@ashlr/lexicon';

/** Reported when package.json cannot be found or read. */
export const UNKNOWN_VERSION = '0.0.0';

/** The directory holding this package's package.json at or above `from` (a file URL or a path). Default: this module, which is always inside the package. */
export function findPackageRoot(from: string = import.meta.url): string | undefined {
  return locatePackage(from)?.root;
}

/** This package's version as seen from `moduleUrl`, or `UNKNOWN_VERSION`. */
export function packageVersion(moduleUrl: string): string {
  return locatePackage(moduleUrl)?.version ?? UNKNOWN_VERSION;
}

/**
 * The package root and version found for a start path, memoized: a process
 * holds a handful of callers (the version flag, the program, the daemon's
 * context line), and each call used to re-walk the tree and re-read
 * package.json. The start path is the key because where the walk ends still
 * depends on where it starts.
 */
const located = new Map<string, { root: string; version: string } | undefined>();

function locatePackage(from: string): { root: string; version: string } | undefined {
  if (!located.has(from)) located.set(from, locatePackageUncached(from));
  return located.get(from);
}

function locatePackageUncached(from: string): { root: string; version: string } | undefined {
  let dir = from.startsWith('file:') ? path.dirname(fileURLToPath(from)) : path.resolve(from);
  for (;;) {
    try {
      const pkg: unknown = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (isRecord(pkg) && pkg.name === PACKAGE_NAME) {
        return { root: dir, version: typeof pkg.version === 'string' ? pkg.version : UNKNOWN_VERSION };
      }
    } catch {
      // Not here, or unreadable. Keep walking.
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
