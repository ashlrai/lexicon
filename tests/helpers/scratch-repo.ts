/**
 * A throwaway directory for the harvest suites to scan. Eleven of them carried
 * this function word for word; keep the one copy here.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Run `run` against an empty directory named `name`, then remove it. The
 * default `repo` is a generic root name, so the directory name itself is never
 * proposed and only what the test writes is; pass a name to test that path.
 * The path is real (no /var -> /private/var symlink on macOS), so it compares
 * equal to what harvest reports.
 */
export async function withScratchRepo(run: (repo: string) => Promise<void>, name = 'repo'): Promise<void> {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-harvest-repo-')));
  const repo = path.join(base, name);
  await fs.mkdir(repo);
  try {
    await run(repo);
  } finally {
    await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}
