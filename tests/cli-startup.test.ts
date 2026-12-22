/**
 * `--version` and `--help` stay byte-identical, and the version path does not
 * load the lexicon core. No timings: a slow machine must not flake this.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FROM_DIST = process.env.LEXICON_E2E_DIST === '1';
const CLI = FROM_DIST ? path.join(ROOT, 'dist/cli/index.js') : path.join(ROOT, 'src/cli/index.ts');
const MCP = FROM_DIST ? path.join(ROOT, 'dist/mcp/server.js') : path.join(ROOT, 'src/mcp/server.ts');
const MCP_BIN = FROM_DIST ? path.join(ROOT, 'dist/mcp/npm-entry.js') : path.join(ROOT, 'src/mcp/npm-entry.ts');
const TRACE = path.join(ROOT, 'tests/helpers/import-trace.mjs');
const HELP = readFileSync(path.join(ROOT, 'tests/fixtures/cli-help.txt'), 'utf8');
const VERSION = `${JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version as string}\n`;

/** Linked by a real command, and by nothing the version flag needs. */
const VERSION_SKIPS = [
  '/src/core/index.ts',
  '/dist/core/index.js',
  '/node_modules/zod/',
  '/node_modules/yaml/',
  '/node_modules/double-metaphone/',
  '/src/cli/commands.ts',
  '/dist/cli/commands.js',
  '/src/cli/program.ts',
  '/dist/cli/program.js',
  '/src/cli/run.ts',
  '/dist/cli/run.js',
  '/node_modules/commander/',
];

/** Help builds the commander program. It still must not load the lexicon core. */
const HELP_SKIPS = [
  '/src/core/index.ts',
  '/dist/core/index.js',
  '/node_modules/zod/',
  '/node_modules/yaml/',
  '/node_modules/double-metaphone/',
  '/src/cli/commands.ts',
  '/dist/cli/commands.js',
  '/src/cli/cmd-voice.ts',
  '/dist/cli/cmd-voice.js',
  '/src/voice/',
  '/dist/voice/',
  '/src/serve/config.ts',
  '/dist/serve/config.js',
  '/src/serve/server.ts',
  '/dist/serve/server.js',
];

function nodeArgs(script: string): string[] {
  return /\.[cm]?js$/.test(script) ? [script] : ['--import', 'tsx', script];
}

function run(script: string, args: readonly string[], traceFile?: string, stdin?: string, env: Record<string, string> = {}): { code: number | null; stdout: string; stderr: string; urls: string } {
  // A file URL, not a filesystem path. On Windows `node --import C:\...`
  // is not a valid specifier, so the process exits before the CLI runs and
  // the hook never creates the trace file.
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(TRACE).href, ...nodeArgs(script), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    input: stdin,
    timeout: 15_000,
    env: { ...process.env, ...env, ...(traceFile ? { LEXICON_IMPORT_TRACE: traceFile } : {}) },
  });
  const urls = traceFile ? readFileSync(traceFile, 'utf8') : '';
  const stderr = [r.error?.message, r.stderr].filter((part) => part).join('\n');
  return { code: r.status, stdout: r.stdout ?? '', stderr, urls };
}

const traceDirs: string[] = [];
afterAll(() => {
  for (const dir of traceDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function traceFile(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'lexicon-trace-'));
  traceDirs.push(dir);
  const file = path.join(dir, 'urls.txt');
  writeFileSync(file, '');
  return file;
}

describe('CLI startup', () => {
  it('prints the package version for --version, -V and -v', () => {
    for (const flag of ['--version', '-V', '-v']) {
      const r = run(CLI, [flag]);
      expect(r.code, `${flag}\n${r.stderr}`).toBe(0);
      expect(r.stdout, flag).toBe(VERSION);
      expect(r.stderr, flag).toBe('');
    }
  });

  it('prints the same help for --help and -h', () => {
    for (const flag of ['--help', '-h']) {
      const r = run(CLI, [flag]);
      expect(r.code, `${flag}\n${r.stderr}`).toBe(0);
      expect(r.stdout, flag).toBe(HELP);
      expect(r.stderr, flag).toBe('');
    }
  });

  it('does not import the core, commander or command handlers for --version', () => {
    const file = traceFile();
    const r = run(CLI, ['--version'], file);
    expect(r.stdout).toBe(VERSION);
    expect(r.code).toBe(0);
    for (const heavy of VERSION_SKIPS) expect(r.urls, heavy).not.toContain(heavy);
  });

  it('does not import the core or command handlers for --help', () => {
    const file = traceFile();
    const r = run(CLI, ['--help'], file);
    expect(r.stdout).toBe(HELP);
    // commander is how help is built. If the trace missed it, the guard below
    // would pass for the wrong reason.
    // From dist, commander is inside the bundle (dist/cli/run.js and its chunks),
    // so the trace sees chunk files instead: --help must load only a few of them,
    // not the handlers' chunks.
    if (FROM_DIST) {
      const loaded = new Set(r.urls.split('\n').filter((url) => url.includes('/dist/cli/chunks/')));
      expect(loaded.size, 'chunks loaded for --help').toBeGreaterThan(0);
      expect(loaded.size, 'chunks loaded for --help').toBeLessThan(readdirSync(path.join(ROOT, 'dist/cli/chunks')).length / 2);
    } else {
      expect(r.urls).toContain('/node_modules/commander/');
    }
    for (const heavy of HELP_SKIPS) expect(r.urls, heavy).not.toContain(heavy);
  });

  it('does not import the core barrel, exporters, importers or packs for stats', () => {
    const file = traceFile();
    const home = mkdtempSync(path.join(tmpdir(), 'lexicon-stats-home-'));
    traceDirs.push(home);
    const lexicon = path.join(home, 'lexicon.yaml');
    writeFileSync(lexicon, 'version: 1\nterms:\n  - canonical: Ashlr.AI\n    aliases: [ashler ai]\n');
    const r = run(CLI, ['stats', '--json'], file, undefined, { HOME: home, XDG_CONFIG_HOME: home, LEXICON_PATH: lexicon });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, termCount: 1 });
    // From dist the modules are folded into chunks and the trace sees chunk
    // files, so only the source run can name them.
    for (const heavy of ['/src/core/index.ts', '/dist/core/index.js', '/src/core/exporters/index.ts', '/src/core/importers/index.ts', '/src/core/packs.ts', '/src/core/registry.ts', '/src/core/harvest.ts']) {
      expect(r.urls, heavy).not.toContain(heavy);
    }
  });

  it('does not import the lexicon core while answering MCP initialize', () => {
    const file = traceFile();
    const r = run(
      MCP,
      [],
      file,
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'startup-test', version: '0' } },
      })}\n`,
    );
    expect(r.stdout).toContain('"protocolVersion":"2025-06-18"');
    expect(r.stdout).toContain('"name":"lexicon"');
    expect(r.urls).not.toContain('/src/core/index.ts');
    expect(r.urls).not.toContain('/dist/core/index.js');
    expect(r.urls).not.toContain('/node_modules/yaml/');
    expect(r.urls).not.toContain('/node_modules/double-metaphone/');
    expect(r.urls).not.toContain('/src/cli/commands.ts');
    expect(r.urls).not.toContain('/dist/cli/commands.js');
    expect(r.urls).not.toContain('/src/cli/cmd-import.ts');
    expect(r.urls).not.toContain('/dist/cli/cmd-import.js');
  });

  it('answers --version and --help through the npm bin entry', () => {
    for (const flag of ['--version', '--help']) {
      const r = run(MCP_BIN, [flag]);
      expect(r.code, `${flag}\n${r.stderr}`).toBe(0);
      expect(r.stdout, flag).toBe(flag === '--version' ? VERSION : 'Usage: lexicon-mcp [--version] [--help]  (stdio MCP server for the personal lexicon; run it from an MCP client)\n');
      expect(r.stderr, flag).toBe('');
    }
  });

  it('answers MCP initialize through the npm bin entry', () => {
    const r = run(
      MCP_BIN,
      [],
      undefined,
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'startup-test', version: '0' } },
      })}\n`,
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('"protocolVersion":"2025-06-18"');
    expect(r.stdout).toContain('"name":"lexicon"');
  });
});
