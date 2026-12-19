/**
 * Reading a file that may not be there yet. A missing file is the normal
 * first-run state for everything this tool keeps (serve.json, the registry
 * state, a lexicon a pack is about to create); any other failure (EACCES,
 * EISDIR, EIO) is a real problem and is thrown as Node raised it, so "not
 * there" is never confused with "there but unreadable".
 *
 * The synchronous probes below are the other side: a question whose only
 * honest answer to any stat failure is "no" (is this a directory, has this
 * file changed). They used to be hand-written try/catch blocks in each caller.
 */
import { promises as fs, statSync, type Stats } from 'node:fs';
import { isEnoent } from './errors.js';

/** The file's bytes, or its text with `'utf8'`; undefined only when nothing is at `file` (ENOENT). */
export async function readFileIfPresent(file: string): Promise<Buffer | undefined>;
export async function readFileIfPresent(file: string, encoding: 'utf8'): Promise<string | undefined>;
export async function readFileIfPresent(file: string, encoding?: 'utf8'): Promise<Buffer | string | undefined> {
  try {
    return encoding === undefined ? await fs.readFile(file) : await fs.readFile(file, encoding);
  } catch (err) {
    if (isEnoent(err)) return undefined;
    throw err;
  }
}

/** `statSync(p)` (symlinks followed), or undefined when it throws for any reason (missing, EACCES, ENOTDIR, a bad path). */
export function statIfPresentSync(p: string): Stats | undefined {
  try {
    return statSync(p);
  } catch {
    return undefined;
  }
}

/**
 * A change stamp for `files`: `size:mtimeMs:ino` per file, `-` for an empty
 * path or one that cannot be stat'd, joined by `|`. Size, modification time
 * and inode together catch a write whether it replaced the file (a rename
 * moves the inode) or rewrote it in place. The MCP server's load cache and
 * the clipboard and expander daemons' reload check compare these.
 */
export function filesStampSync(files: readonly string[]): string {
  return files
    .map((file) => {
      const st = file === '' ? undefined : statIfPresentSync(file);
      return st ? `${st.size}:${st.mtimeMs}:${st.ino}` : '-';
    })
    .join('|');
}
