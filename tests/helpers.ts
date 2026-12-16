/**
 * Fakes shared by the CLI suites. Each of these existed in four to seven
 * copies, which is how two of them quietly drifted apart; keep new ones here
 * rather than next to the first test that needs them.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IO } from '../src/cli/io.js';
import type { PromptChoice, Prompter } from '../src/cli/prompt.js';

/** An `IO` that accumulates what a handler printed, so a test can assert on it. */
export function makeIO(): IO & { out: string; err: string } {
  const sink = {
    out: '',
    err: '',
    stdout(s: string) {
      sink.out += s;
    },
    stderr(s: string) {
      sink.err += s;
    },
  };
  return sink;
}

/** One scripted answer: free text, a choice index, or several indices for a multi-select. */
export type Answer = string | number | number[];

/**
 * A `Prompter` that replays `answers` in order and records every question it
 * was asked. Running out of answers throws rather than returning a default, so
 * an unexpected extra prompt fails the test instead of being silently accepted.
 * `defaults` is index-aligned with `asked`: the `default` each prompt offered
 * (`undefined` for choices, which take none), so a test can assert what Enter
 * would have accepted, not only what the scripted answer returned.
 */
export function scripted(answers: Answer[]): Prompter & { asked: string[]; defaults: (string | boolean | undefined)[]; closed: boolean } {
  const queue = [...answers];
  const next = (question: string): Answer => {
    if (queue.length === 0) throw new Error(`no scripted answer for: ${question}`);
    return queue.shift() as Answer;
  };
  const fake = {
    asked: [] as string[],
    defaults: [] as (string | boolean | undefined)[],
    closed: false,
    async ask(question: string, opts?: { default?: string }): Promise<string> {
      fake.asked.push(question);
      fake.defaults.push(opts?.default);
      const a = String(next(question));
      return a === '' && opts?.default !== undefined ? opts.default : a;
    },
    async confirm(question: string, def = false): Promise<boolean> {
      fake.asked.push(question);
      fake.defaults.push(def);
      const a = String(next(question)).toLowerCase();
      return a === '' ? def : a.startsWith('y');
    },
    async choose<T>(question: string, choices: PromptChoice<T>[], opts?: { multi?: boolean }): Promise<T[]> {
      fake.asked.push(question);
      fake.defaults.push(undefined);
      const a = next(question);
      const idx = Array.isArray(a) ? a : [Number(a)];
      if (!opts?.multi && idx.length !== 1) throw new Error('single choice expects one index');
      return idx.map((i) => choices[i - 1].value);
    },
    close(): void {
      fake.closed = true;
    },
  };
  return fake;
}

/**
 * `s` single-quoted as a printed command quotes a word that needs it, written
 * out for each platform rather than through the code's own helper: POSIX
 * (`'` as `'\''`), or on Windows PowerShell (`'` doubled).
 */
export function quotedForShell(s: string): string {
  return process.platform === 'win32' ? `'${s.replace(/'/g, "''")}'` : `'${s.replace(/'/g, `'\\''`)}'`;
}

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/**
 * Compile `source` once into a plain-JavaScript entry at `outFile` that a
 * bare `node` child process runs, for tests that need real, separate
 * processes (a cross-process lock cannot be shown from inside the suite).
 *
 * The entries this replaces ran under `node --import tsx`, which pays the
 * TypeScript transform in every child: about two seconds each on a quiet
 * machine, and on a loaded runner enough that a dozen children all starting
 * together convoyed behind the lexicon lock and the tail of the queue timed
 * out. One bundle turns each child into the same ~50 ms of startup the
 * shipped CLI pays. Imports in `source` resolve from the repository root, so
 * `'./src/core/store.js'` names the same file it would anywhere else in the
 * repo; the `require` shim is the one scripts/build-bundle.mjs gives the
 * plugin bundles for the same reason (bundled CommonJS still calls it).
 */
export async function bundleChildEntry(source: string, outFile: string): Promise<string> {
  const { build } = await import('esbuild');
  await build({
    stdin: { contents: source, resolveDir: REPO_ROOT, sourcefile: 'child-entry.mts', loader: 'ts' },
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    legalComments: 'none',
    logLevel: 'silent',
  });
  return outFile;
}

/**
 * Bounded per-file subprocess concurrency: Vitest already runs files in
 * parallel across workers, so capping inner concurrency prevents process
 * oversubscription on multi-core hosts while staying serial on Windows.
 */
export const SUBPROCESS_CONCURRENCY = process.platform === 'win32' ? 1 : Math.min(6, Math.max(1, os.availableParallelism() - 1));

export interface CliExecResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

/**
 * Returns a plain-JS CLI entry point for subprocess tests. In CI (where
 * `LEXICON_E2E_DIST=1` is set after `npm run build`), reuses `dist/cli/index.js`
 * with zero bundling cost. Locally, bundles `src/cli/index.ts` once under
 * `node_modules/` so `findPackageRoot()` still resolves `package.json` and `packs/`.
 */
export async function prepareCliEntry(): Promise<{ entry: string; cleanup: () => void }> {
  const distCli = path.join(REPO_ROOT, 'dist', 'cli', 'index.js');
  if (process.env.LEXICON_E2E_DIST === '1' && existsSync(distCli)) {
    return { entry: distCli, cleanup: () => undefined };
  }
  const dir = mkdtempSync(path.join(REPO_ROOT, 'node_modules', '.lexicon-test-cli-'));
  const entry = await bundleChildEntry("import './src/cli/index.js';", path.join(dir, 'cli.mjs'));
  return {
    entry,
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  };
}

/** Runs `node <entry> ...args` asynchronously without throwing on non-zero exit codes. */
export function execCli(
  entry: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; input?: string } = {},
): Promise<CliExecResult> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [entry, ...args],
      {
        cwd: opts.cwd ?? REPO_ROOT,
        env: opts.env ?? process.env,
        encoding: 'utf8',
        timeout: opts.timeout ?? 30_000,
      },
      (err, stdout, stderr) => {
        const execErr = err as (Error & { code?: number | string; signal?: NodeJS.Signals | null }) | null;
        const status = execErr ? (typeof execErr.code === 'number' ? execErr.code : null) : 0;
        const signal = execErr?.signal ?? null;
        const error = execErr && typeof execErr.code !== 'number' && !signal ? execErr : undefined;
        resolve({ status, signal, stdout: stdout ?? '', stderr: stderr ?? '', error });
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input, 'utf8');
    else child.stdin?.end();
  });
}
