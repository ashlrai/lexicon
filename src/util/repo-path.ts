/**
 * Paths inside a git repository: finding its root, and turning a path git
 * printed into one for the platform.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * The nearest directory at or above `start` that holds a `.git` entry (a
 * directory, or the file a worktree or submodule has), or undefined when the
 * walk reaches the filesystem root. `exists` is injectable for tests.
 */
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
 * Turn a path git printed (`src/foo.ts`, always with `/`) into a path for
 * `platform`. Git on Windows still uses `/`. A backslash is accepted too.
 */
export function joinGitPath(root: string, gitRel: string, platform: NodeJS.Platform = process.platform): string {
  const parts = gitRel.split(/[/\\]/).filter((part) => part !== '' && part !== '.');
  const p = platform === 'win32' ? path.win32 : path.posix;
  return p.join(root, ...parts);
}
