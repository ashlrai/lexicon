/**
 * Turn a path git printed (`src/foo.ts`, always with `/`) into a path for
 * `platform`. Git on Windows still uses `/`. A backslash is accepted too.
 */
import { existsSync, promises as fs, realpathSync } from 'node:fs';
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

/** `canonicalPath` for the synchronous callers (the MCP helpers). */
export function canonicalPathSync(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    // The native realpath, like fs.promises.realpath: on Windows it expands
    // 8.3 short names (RUNNER~1), so the sync and async forms always agree.
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/**
 * `canonicalPathSync` for a file that may not exist yet: its own realpath when
 * it does, else the canonicalized parent directory with the file name
 * reattached, else the plain resolved path. One level only: a parent that is
 * missing too keeps its spelling (`canonicalPathDeep` walks further up). The
 * registry scope hash and the MCP write gate key a not-yet-written file on
 * this, so a path under a symlinked directory gets the identity the file will
 * have once it is written.
 */
export function canonicalNewPathSync(filePath: string): string {
  try {
    return realpathSync.native(path.resolve(filePath));
  } catch {
    return path.join(canonicalPathSync(path.dirname(filePath)), path.basename(filePath));
  }
}

/**
 * `canonicalPath` for a path whose tail may not exist yet: realpath the
 * nearest ancestor that does, then reattach the missing suffix unchanged. A
 * lock or a comparison that must identify a not-yet-written file under a
 * symlinked directory gets the same identity as the write that will land
 * there. When nothing realpaths, the resolved path stands as it is.
 */
export async function canonicalPathDeep(filePath: string): Promise<string> {
  const abs = path.resolve(filePath);
  const suffix: string[] = [];
  for (let dir = abs; ; ) {
    try {
      return path.join(await fs.realpath(dir), ...suffix);
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return abs;
      suffix.unshift(path.basename(dir));
      dir = parent;
    }
  }
}
