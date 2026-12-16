/**
 * Turn a path git printed (`src/foo.ts`, always with `/`) into a path for
 * `platform`. Git on Windows still uses `/`. A backslash is accepted too.
 */
import { existsSync, realpathSync, promises as fs } from 'node:fs';
import path from 'node:path';

export function joinGitPath(root: string, gitRel: string, platform: NodeJS.Platform = process.platform): string {
  const parts = gitRel.split(/[/\\]/).filter((part) => part !== '' && part !== '.');
  const p = platform === 'win32' ? path.win32 : path.posix;
  return p.join(root, ...parts);
}

/** Walk up from `start` until a directory containing `.git` (inclusive) or the filesystem root. */
export function findGitRoot(start: string, exists: (p: string) => boolean = existsSync): string | undefined {
  let dir = path.resolve(start);
  for (;;) {
    if (exists(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Absolute path with symlinks resolved when the path exists (macOS /var vs
 * /private/var); the plain resolved path when it does not (including a
 * dangling link, whose missing destination is never invented).
 */
export async function canonicalPath(filePath: string): Promise<string> {
  const resolved = path.resolve(filePath);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

/** `canonicalPath` for a caller that cannot await. */
export function canonicalPathSync(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}
