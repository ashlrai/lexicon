/**
 * Throwaway directories for the harvest suites to scan. Eleven of them carried
 * withScratchRepo word for word and six more a `repoWith` of their own; keep
 * the one copy of each here.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { onTestFinished } from 'vitest';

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

/**
 * A scratch directory named `repo` holding `files` (name to content; a bare
 * string is the content of `marker.ts`), for the suites that harvest one
 * fixture per test. Call it inside a test: the directory is removed when that
 * test finishes. Like withScratchRepo, the path is real and its own name is
 * never proposed.
 */
export async function scratchRepoWith(files: string | Record<string, string>): Promise<string> {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-harvest-repo-')));
  onTestFinished(() => fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const repo = path.join(base, 'repo');
  await fs.mkdir(repo);
  for (const [name, body] of Object.entries(typeof files === 'string' ? { 'marker.ts': files } : files)) {
    await fs.writeFile(path.join(repo, name), body);
  }
  return repo;
}
