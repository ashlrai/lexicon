/**
 * The plugin's MCP entry, `plugin/mcp-server.mjs` (built from
 * src/mcp/plugin-entry.ts). Claude Code spawns it once per session and it
 * loads `mcp-main.mjs` from beside itself, so these tests run the committed
 * stub the way the plugin does: copied into a scratch directory next to a stub
 * `mcp-main.mjs`, under a scratch HOME. Pinned here: the stub itself answers
 * `--version`/`--help` (no bundle load), a missing or mismatched bundle says
 * how to fix it on stderr and exits 1 with nothing on stdout (the protocol
 * channel), and Node's compile cache goes beside the user's own lexicon only
 * when that directory already exists.
 */
import { spawnSync } from 'node:child_process';
import nodeModule from 'node:module';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ENTRY = fileURLToPath(new URL('../plugin/mcp-server.mjs', import.meta.url));
const MAIN = fileURLToPath(new URL('../plugin/mcp-main.mjs', import.meta.url));
const NEXT_STEP = /claude plugin update lexicon@ashlrai/;
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  lexiconDir: string;
}

/** Run the stub beside `main` (an mcp-main.mjs source, a path to copy, or undefined for none). */
async function runEntry(
  main: { source: string } | { copy: string } | undefined,
  opts: { lexiconDirExists?: boolean; argv?: string[] } = {},
): Promise<Run> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-mcp-entry-'));
  dirs.push(root);
  const pluginDir = path.join(root, 'plugin');
  const lexiconDir = path.join(root, 'config', 'lexicon');
  await fs.mkdir(pluginDir, { recursive: true });
  if (opts.lexiconDirExists) await fs.mkdir(lexiconDir, { recursive: true });
  await fs.copyFile(ENTRY, path.join(pluginDir, 'mcp-server.mjs'));
  if (main && 'source' in main) await fs.writeFile(path.join(pluginDir, 'mcp-main.mjs'), main.source);
  if (main && 'copy' in main) await fs.copyFile(main.copy, path.join(pluginDir, 'mcp-main.mjs'));
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: '@ashlr/lexicon', version: '9.9.9' }));
  const { NODE_DISABLE_COMPILE_CACHE: _drop, NODE_COMPILE_CACHE: _drop2, ...base } = process.env;
  const result = spawnSync(process.execPath, [path.join(pluginDir, 'mcp-server.mjs'), ...(opts.argv ?? ['--version'])], {
    cwd: root,
    input: '',
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...base, HOME: root, LEXICON_PATH: path.join(lexiconDir, 'lexicon.yaml') },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, lexiconDir };
}

describe('plugin/mcp-server.mjs (the plugin MCP entry)', () => {
  it('runs the server bundle beside it: --version reaches stdout and the exit is 0', async () => {
    const run = await runEntry({ copy: MAIN });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('9.9.9\n');
  });

  it('answers --help itself: the bundle is not needed for a flag', async () => {
    const run = await runEntry(undefined, { argv: ['--help'] });
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/^Usage: lexicon-mcp /);
    expect(run.stderr).toBe('');
  });

  it('passes the command-line arguments to the bundle', async () => {
    const run = await runEntry(
      { source: 'export async function run(argv) { process.stdout.write(JSON.stringify(argv) + "\\n"); }\n' },
      { argv: ['mcp-test-arg'] },
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('["mcp-test-arg"]\n');
  });

  it('a missing bundle exits 1 with the fix on stderr and nothing on stdout', async () => {
    const run = await runEntry(undefined, { argv: ['mcp-test-arg'] });
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toMatch(/^lexicon-mcp: .*mcp-main\.mjs/);
    expect(run.stderr).toMatch(NEXT_STEP);
  });

  it('a bundle from another version without run() is a mismatch with the same fix', async () => {
    const run = await runEntry({ source: 'export const unrelated = 1;\n' }, { argv: ['mcp-test-arg'] });
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('has no run export');
    expect(run.stderr).toMatch(NEXT_STEP);
  });

  it('a bundle that does not parse exits 1 with the fix', async () => {
    const run = await runEntry({ source: 'export const run = ;\n' }, { argv: ['mcp-test-arg'] });
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toMatch(NEXT_STEP);
  });

  it.runIf(typeof (nodeModule as { enableCompileCache?: unknown }).enableCompileCache === 'function')(
    'compiles into the cache beside an existing lexicon directory, and creates no directory on a fresh machine',
    async () => {
      const existing = await runEntry({ copy: MAIN }, { lexiconDirExists: true, argv: ['mcp-test-arg'] });
      expect(existsSync(path.join(existing.lexiconDir, 'node-compile-cache'))).toBe(true);
      const fresh = await runEntry({ copy: MAIN }, { argv: ['mcp-test-arg'] });
      expect(existsSync(fresh.lexiconDir)).toBe(false);
    },
  );
});
