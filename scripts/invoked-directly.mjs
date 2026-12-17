/**
 * True when the module at `moduleUrl` is the script Node was started with, so
 * a CI script can export its logic for tests and still run as a command.
 * Both sides are resolved through symlinks; a path that does not resolve is
 * not a direct invocation.
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function invokedDirectly(moduleUrl, entry = process.argv[1]) {
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
