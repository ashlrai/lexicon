/**
 * Was this module run directly? The entry-point guard every executable
 * module needs (`if (isMainModule(import.meta.url)) main()` instead of an
 * import side effect). Dependency-free, like the rest of `src/util/`.
 */
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * True when `process.argv[1]` names `moduleUrl` (the caller's
 * `import.meta.url`): `node server.js` yes, `import './server.js'` no. Both
 * sides are realpath'd so a `bin` symlink still matches the resolved module.
 * A missing entry or an unresolvable path answers false, not an exception.
 */
export function isMainModule(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
