/**
 * Reading a file that may not be there yet. A missing file is the normal
 * first-run state for everything this tool keeps (serve.json, the registry
 * state, a lexicon a pack is about to create); any other failure (EACCES,
 * EISDIR, EIO) is a real problem and is thrown as Node raised it, so "not
 * there" is never confused with "there but unreadable".
 */
import { promises as fs } from 'node:fs';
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
