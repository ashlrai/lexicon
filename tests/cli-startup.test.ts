/**
 * `--version` and `--help` stay byte-identical, the version path does not load
 * the lexicon core, and a term command loads neither `doctor`, `install` nor
 * zod's locales. No timings: a slow machine must not flake this.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FROM_DIST = process.env.LEXICON_E2E_DIST === '1';
const CLI = FROM_DIST ? path.join(ROOT, 'dist/cli/index.js') : path.join(ROOT, 'src/cli/index.ts');
const MCP = FROM_DIST ? path.join(ROOT, 'dist/mcp/server.js') : path.join(ROOT, 'src/mcp/server.ts');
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

function run(script: string, args: readonly string[], traceFile?: string, stdin?: string, env: NodeJS.ProcessEnv = {}): { code: number | null; stdout: string; stderr: string; urls: string } {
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

/** A private home, so a command that reads the lexicon never touches the real one. */
function tempHome(withLexiconDir: boolean): { env: NodeJS.ProcessEnv; lexiconDir: string } {
  const home = mkdtempSync(path.join(tmpdir(), 'lexicon-startup-home-'));
  traceDirs.push(home);
  const lexiconDir = path.join(home, '.config', 'lexicon');
  if (withLexiconDir) mkdirSync(lexiconDir, { recursive: true });
  return {
    lexiconDir,
    env: {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_STATE_HOME: path.join(home, '.state'),
      XDG_RUNTIME_DIR: '',
      LEXICON_PATH: '',
      // Unset, not empty: Node reads an empty NODE_DISABLE_COMPILE_CACHE as "disabled".
      NODE_COMPILE_CACHE: undefined,
      NODE_DISABLE_COMPILE_CACHE: undefined,
    },
  };
}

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

  it('does not import doctor, install or zod locales for a term command', () => {
    const file = traceFile();
    const r = run(CLI, ['path'], file, undefined, tempHome(true).env);
    expect(r.code, r.stderr).toBe(0);
    for (const unused of ['/cli/cmd-doctor.', '/cli/cmd-install.', '/cli/claude-settings.']) expect(r.urls, unused).not.toContain(unused);
    if (FROM_DIST) {
      // Bundled, modules are chunks: none that `path` loads may carry the
      // doctor, the installer or a zod locale other than English.
      const chunks = [...new Set(r.urls.split('\n').filter((url) => url.includes('/dist/cli/chunks/')))];
      expect(chunks.length).toBeGreaterThan(0);
      for (const url of chunks) {
        const code = readFileSync(new URL(url), 'utf8');
        for (const unused of ['// src/cli/cmd-doctor.ts', '// src/cli/cmd-install.ts', 'zod/v4/locales/fr.js']) expect(code, `${unused} in ${url}`).not.toContain(unused);
      }
    }
  });

  it('never imports zod as the named `z`, which keeps every locale in the bundles', () => {
    // `import { z } from 'zod'` hands esbuild a namespace object it cannot
    // shake: about 550 KB of locales and JSON-schema converters in the CLI
    // and the MCP bundle. `import * as z from 'zod'` is the same API.
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.ts$/.test(entry.name) && /import\s*\{[^}]*\bz\b[^}]*\}\s*from\s*['"]zod['"]/.test(readFileSync(full, 'utf8'))) offenders.push(path.relative(ROOT, full));
      }
    };
    walk(path.join(ROOT, 'src'));
    expect(offenders).toEqual([]);
  });

  it.runIf(typeof (nodeModule as { enableCompileCache?: unknown }).enableCompileCache === 'function')(
    'keeps a compile cache beside an existing lexicon directory; a dry run or a missing directory writes nothing',
    () => {
      const present = tempHome(true);
      expect(run(CLI, ['path'], undefined, undefined, present.env).code).toBe(0);
      expect(existsSync(path.join(present.lexiconDir, 'node-compile-cache'))).toBe(true);

      const off = tempHome(true);
      expect(run(CLI, ['path'], undefined, undefined, { ...off.env, NODE_DISABLE_COMPILE_CACHE: '1' }).code).toBe(0);
      expect(existsSync(path.join(off.lexiconDir, 'node-compile-cache'))).toBe(false);

      const dryRun = tempHome(true);
      expect(run(CLI, ['add', 'Ashlr.AI', 'Ashler', '--dry-run'], undefined, undefined, dryRun.env).code).toBe(0);
      expect(readdirSync(dryRun.lexiconDir)).toEqual([]);

      const fresh = tempHome(false);
      expect(run(CLI, ['path'], undefined, undefined, fresh.env).code).toBe(0);
      expect(run(CLI, ['--help'], undefined, undefined, fresh.env).code).toBe(0);
      expect(existsSync(fresh.lexiconDir)).toBe(false);
    },
  );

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
});
