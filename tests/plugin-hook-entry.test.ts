/**
 * The plugin's hook entry, `plugin/hook.mjs` (built from
 * src/hooks/plugin-entry.ts). Claude Code spawns it on every prompt and it
 * loads `hook-main.mjs` from beside itself, so these tests run the committed
 * bundle the way the plugin does: copied into a scratch directory next to a
 * stub `hook-main.mjs`, under a scratch HOME. The contract pinned here is the
 * one a user depends on: the hook always exits 0, a broken or mismatched
 * bundle says how to fix it on stderr and never writes to stdout (the
 * protocol channel), and Node's compile cache goes beside the user's own
 * lexicon, never into a shared temp directory.
 */
import { spawnSync } from 'node:child_process';
import nodeModule from 'node:module';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ENTRY = fileURLToPath(new URL('../plugin/hook.mjs', import.meta.url));
const NEXT_STEP = /claude plugin update lexicon@ashlrai/;
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Where the global lexicon lives for this run (LEXICON_PATH). */
  lexiconDir: string;
}

/** Run the entry beside `main` (the hook-main.mjs source, or undefined for none). */
async function runEntry(main: string | undefined, env: NodeJS.ProcessEnv = {}): Promise<Run> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-hook-entry-'));
  dirs.push(root);
  const pluginDir = path.join(root, 'plugin');
  const lexiconDir = path.join(root, 'config', 'lexicon');
  await fs.mkdir(pluginDir, { recursive: true });
  await fs.copyFile(ENTRY, path.join(pluginDir, 'hook.mjs'));
  if (main !== undefined) await fs.writeFile(path.join(pluginDir, 'hook-main.mjs'), main);
  const { NODE_DISABLE_COMPILE_CACHE: _drop, NODE_COMPILE_CACHE: _drop2, ...base } = process.env;
  const result = spawnSync(process.execPath, [path.join(pluginDir, 'hook.mjs')], {
    cwd: root,
    input: '{}',
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...base, HOME: root, LEXICON_PATH: path.join(lexiconDir, 'lexicon.yaml'), ...env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, lexiconDir };
}

describe('plugin/hook.mjs (the plugin hook entry)', () => {
  it('runs the bundle beside it: main() output reaches stdout and the exit is 0', async () => {
    const run = await runEntry(
      'export async function main() { process.stdout.write(JSON.stringify({ ran: true }) + "\\n"); }\n',
    );
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ran: true });
    expect(run.stderr).toBe('');
  });

  it('keeps the exit code main() chose when it returns normally', async () => {
    const run = await runEntry('export async function main() { process.exitCode = 0; }\n');
    expect(run.status).toBe(0);
  });

  it('exits 0 with the fix on stderr, and nothing on stdout, when hook-main.mjs is missing', async () => {
    const run = await runEntry(undefined);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toMatch(/^lexicon hook: /);
    expect(run.stderr).toMatch(/hook-main\.mjs/);
    expect(run.stderr).toMatch(NEXT_STEP);
  });

  it('exits 0 with the fix on stderr when the bundle throws while loading', async () => {
    const run = await runEntry('throw new Error("bundle is corrupt");\nexport async function main() {}\n');
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toMatch(/lexicon hook: bundle is corrupt/);
    expect(run.stderr).toMatch(NEXT_STEP);
  });

  it('treats a bundle from a mismatched version (no main export) as a broken bundle, with the fix', async () => {
    const run = await runEntry('export const somethingElse = 1;\n');
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toMatch(/^lexicon hook: /);
    expect(run.stderr).toMatch(NEXT_STEP);
  });

  it('exits 0 and reports the message when main() rejects', async () => {
    const run = await runEntry('export async function main() { process.exitCode = 3; throw new Error("boom"); }\n');
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toBe('lexicon hook: boom\n');
  });

  it.runIf(typeof (nodeModule as { enableCompileCache?: unknown }).enableCompileCache === 'function')(
    'keeps the compile cache beside the global lexicon, and NODE_DISABLE_COMPILE_CACHE=1 turns it off',
    async () => {
      const main = 'export async function main() {}\n';
      const on = await runEntry(main);
      expect(on.status).toBe(0);
      expect(existsSync(path.join(on.lexiconDir, 'node-compile-cache'))).toBe(true);

      const off = await runEntry(main, { NODE_DISABLE_COMPILE_CACHE: '1' });
      expect(off.status).toBe(0);
      expect(existsSync(path.join(off.lexiconDir, 'node-compile-cache'))).toBe(false);
    },
  );
});
