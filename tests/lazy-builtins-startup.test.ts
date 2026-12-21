/**
 * The prompt hook runs on every prompt and the MCP server starts with every
 * Claude Code session, so a builtin either one loads at import is paid on
 * every one of them. `node:crypto` costs about 4 ms to load and
 * `node:child_process` 1 to 2 ms more (it pulls in `net`, `dgram` and
 * streams), and an ordinary prompt or a server start needs neither: the
 * modules that use them load them on first use (src/util/builtins.ts).
 *
 * These run the committed bundles the way the plugin does, under a scratch
 * HOME, and read Node's own list of loaded builtins at exit. A static
 * `import ... from 'node:crypto'` reappearing anywhere in either graph fails
 * here; rebuild the bundle (`npm run build:bundle`) after a fix.
 */
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { banner, builtinsViaRequire, lazyCommanderChildProcess } from '../scripts/bundle-shared.mjs';

const PLUGIN = fileURLToPath(new URL('../plugin/', import.meta.url));
const REPO = fileURLToPath(new URL('..', import.meta.url));
const LAZY = ['crypto', 'child_process'];
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

interface Run {
  status: number | null;
  stdout: string;
  /** Builtins loaded during the run that were not loaded before it started. */
  loaded: string[];
}

/** Run `entry` with `input` on stdin and a small global lexicon, under a scratch HOME. */
async function run(entry: string, input: string | ((root: string) => string)): Promise<Run> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-lazy-builtins-')));
  dirs.push(root);
  const lexicon = path.join(root, 'config', 'lexicon', 'lexicon.yaml');
  await fs.mkdir(path.dirname(lexicon), { recursive: true });
  await fs.writeFile(lexicon, 'version: 1\nterms:\n  - canonical: Ashlr.AI\n    aliases: [Ashler]\n');
  const trace = path.join(root, 'loaded.txt');
  const preload = path.join(root, 'trace.cjs');
  await fs.writeFile(
    preload,
    [
      "const before = new Set(process.moduleLoadList);",
      "process.on('exit', () => require('node:fs').writeFileSync(" + JSON.stringify(trace) + ",",
      "  process.moduleLoadList.filter((m) => !before.has(m) && m.startsWith('NativeModule ')).map((m) => m.slice(13)).join('\\n')));",
    ].join('\n'),
  );
  const { NODE_OPTIONS: _drop, ...base } = process.env;
  const result = spawnSync(process.execPath, ['--require', preload, path.join(PLUGIN, entry)], {
    cwd: root,
    input: typeof input === 'function' ? input(root) : input,
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...base, HOME: root, LEXICON_PATH: lexicon, NODE_DISABLE_COMPILE_CACHE: '1' },
  });
  const loaded = (await fs.readFile(trace, 'utf8')).split('\n').filter(Boolean);
  return { status: result.status, stdout: result.stdout, loaded };
}

function prompt(text: string): (root: string) => string {
  return (root) => JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: text, cwd: root, session_id: 't' });
}

describe('builtins the hot paths leave unloaded', () => {
  it('an ordinary prompt the hook has nothing to correct loads neither crypto nor child_process', async () => {
    const r = await run('hook.mjs', prompt('please refactor the parser and run the tests again'));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    // The trace saw the hook's own imports (fs/promises at least), so an empty list is not a dead preload.
    expect(r.loaded.length).toBeGreaterThan(0);
    expect(r.loaded.filter((m) => LAZY.includes(m))).toEqual([]);
  });

  it('a prompt it corrects still corrects, and the hits lock stays crypto-free', async () => {
    const r = await run('hook.mjs', prompt('deploy ashler today'));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Ashlr.AI');
    // Recording the hit takes hits.json's lock; its token comes from
    // secureRandomBytes (no `node:crypto` import), so neither builtin should load.
    expect(r.loaded.filter((m) => LAZY.includes(m))).toEqual([]);
    // On POSIX that token is read from /dev/urandom, so WebCrypto (whose key,
    // util and stream internals cost 2 to 6 ms on first use) stays unloaded too.
    if (process.platform !== 'win32') expect(r.loaded.filter((m) => m.startsWith('internal/crypto/'))).toEqual([]);
  });

  it('the MCP server starts, initializes and lists its tools without either', async () => {
    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ];
    const r = await run('mcp-server.mjs', messages.map((m) => JSON.stringify(m)).join('\n') + '\n');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('"id":2');
    expect(r.stdout).toContain('normalize_transcript');
    expect(r.loaded.filter((m) => LAZY.includes(m))).toEqual([]);
  });
});

describe('builtins the CLI command handlers leave unloaded', () => {
  it('importing the shared command handlers and commander loads neither readline nor child_process', async () => {
    // `list`, `stats` and the other everyday commands import src/cli/commands.ts
    // and, through it, the core index. readline is only for interactive prompts
    // and child_process only for git and the import sources, so both load on use.
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-lazy-cli-')));
    dirs.push(root);
    const outfile = path.join(root, 'commands.mjs');
    await build({
      absWorkingDir: REPO,
      entryPoints: ['src/cli/commands.ts'],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      banner: { js: banner },
      logLevel: 'silent',
      plugins: [builtinsViaRequire, lazyCommanderChildProcess],
    });
    const probe = path.join(root, 'probe.mjs');
    await fs.writeFile(
      probe,
      [
        'const before = new Set(process.moduleLoadList);',
        // A file URL, not a path: on Windows the ESM loader reads `C:\\...` as a URL with scheme `c:`.
        `await import(${JSON.stringify(pathToFileURL(outfile).href)});`,
        "const loaded = process.moduleLoadList.filter((m) => !before.has(m) && m.startsWith('NativeModule ')).map((m) => m.slice(13));",
        'console.log(JSON.stringify(loaded));',
      ].join('\n'),
    );
    const r = spawnSync(process.execPath, [probe], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, HOME: root } });
    expect(r.stderr).toBe('');
    const loaded = JSON.parse(r.stdout) as string[];
    expect(loaded.length).toBeGreaterThan(0);
    expect(loaded.filter((m) => ['readline', 'child_process'].includes(m))).toEqual([]);
  });
});
