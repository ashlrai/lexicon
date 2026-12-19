/**
 * The process-level contract of the CLI entry (index.ts dispatching to
 * run.ts, and run.ts shaping commander usage errors under --json). These run
 * the real entry in a bundled child process, like tests/cli-error-hints.test.ts;
 * the modules cannot be imported in-process because run.ts executes on load.
 * The lone version flags, the unknown-command stderr hint and the missing-
 * argument example are pinned in cli-startup.test.ts and cli-first-run.test.ts.
 */
import { spawn, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildProgram } from '../src/cli/program.js';
import { bundleChildEntry, makeIO } from './helpers.js';

let dir: string;
let cli: string;
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon cli entry ')));
  await fs.mkdir(path.join(dir, '.git'));
  const lexicon = path.join(dir, 'lexicon.yaml');
  // More terms than one pipe buffer holds, so `list` is still writing when
  // the EPIPE test's reader goes away.
  await fs.writeFile(
    lexicon,
    'version: 1\nterms:\n' +
      Array.from({ length: 4000 }, (_, i) => `  - canonical: TermNumber${i}\n    aliases: [misspelling${i}]\n`).join(''),
  );
  env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    LEXICON_PATH: lexicon,
    XDG_CONFIG_HOME: dir,
    XDG_STATE_HOME: dir,
    XDG_RUNTIME_DIR: dir,
    LEXICON_DEBUG: '',
    NO_COLOR: '1',
  };
  delete env.LEXICON_TRUST_ALL;
  delete env.LEXICON_CWD;
  cli = await bundleChildEntry("import './src/cli/index.js';", path.join(dir, 'lexicon.mjs'));
});

afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function run(args: string[]) {
  return spawnSync(process.execPath, [cli, '--cwd', dir, ...args], {
    cwd: dir,
    env,
    encoding: 'utf8',
    timeout: 20_000,
  });
}

describe('usage errors under --json get a stdout document as well as stderr', () => {
  it('a usage error on voice --json also carries the exit code it promised', () => {
    const r = run(['voice', '--bogus', '--json']);
    expect(r.status).toBe(1);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: false, code: 1, nextStep: 'see the usage: lexicon voice --help' });
    expect(doc.error).toContain("unknown option '--bogus'");
    // voice only: other commands do not carry `code` on a usage error.
    const other = run(['list', '--bogus', '--json']);
    expect(JSON.parse(other.stdout)).not.toHaveProperty('code');
  });

  it('under --json=v1 the document is wrapped in the versioned envelope', () => {
    const r = run(['frobnicate', '--json=v1']);
    expect(r.status).toBe(1);
    const doc = JSON.parse(r.stdout);
    expect(doc.schemaVersion).toBe(1);
    expect(doc.ok).toBe(false);
    // Under --json=v1 the program itself takes an action, so the unknown word
    // is an excess argument of `lexicon`, not an unknown command; the error
    // names it and lists the real commands either way.
    expect(doc.data).toMatchObject({
      ok: false,
      error: expect.stringContaining('not "frobnicate"'),
      nextStep: 'see the usage: lexicon --help',
    });
  });
});

// Catches: `hook` and `mcp` own stdout themselves, so run.ts refuses the
// versioned transport in preAction rather than wrapping a JSON-RPC stream in a
// second envelope. The refusal is a CliRefusal (not a CommanderError), so the
// document comes from the generic catch, not the usage-error branch.
describe('commands with their own stdout protocol refuse --json=v1', () => {
  it.each(['hook', 'mcp'])('%s says so on both channels and exits 1', (command) => {
    const r = run([command, '--json=v1']);
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({
      schemaVersion: 1,
      ok: false,
      data: {
        ok: false,
        error: `${command} uses its own stdout protocol`,
        nextStep: `run lexicon ${command} without --json=v1`,
      },
    });
    expect(r.stderr).toContain(`${command} uses its own stdout protocol`);
    expect(r.stderr).toContain(`run lexicon ${command} without --json=v1`);
  });
});

describe('the versioned transport on the program itself', () => {
  it('`lexicon --json=v1` answers the command list instead of human help', () => {
    const r = run(['--json=v1']);
    expect(r.status).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ schemaVersion: 1, ok: true, data: { ok: true } });
    // The advertised list is the program's own commands, in order.
    expect(doc.data.commands).toEqual(buildProgram(makeIO()).commands.map((c) => c.name()));
  });

  it('`lexicon -v --json=v1` reads -v as --version inside the envelope', () => {
    // The rewrite fires for the lone -v only; with any other argument it stays
    // an unknown option, as `list -v` shows (tests/cli-first-run.test.ts).
    const r = spawnSync(process.execPath, [cli, '-v', '--json=v1'], { cwd: dir, env, encoding: 'utf8', timeout: 20_000 });
    expect(r.status).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ schemaVersion: 1, ok: true });
    expect(doc.data.output).toMatch(/^\d+\.\d+\.\d+\n$/);
  });
});

describe('a closed stdout pipe is a quiet exit, not a crash', () => {
  it('lexicon list exits 0 when the reader goes away mid-list', async () => {
    const child = spawn(process.execPath, [cli, '--cwd', dir, 'list'], {
      cwd: dir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    // The lexicon holds 4000 terms, far more output than one pipe buffer
    // holds, so the child is still writing when the read end closes.
    child.stdout.once('data', () => child.stdout.destroy());
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(null); }, 20_000);
      child.on('close', (c) => { clearTimeout(timer); resolve(c); });
    });
    expect(code).toBe(0);
    expect(stderr).not.toContain('EPIPE');
  });
});

// Catches: a missing chunk (a half-installed or pruned node_modules tree) was
// an unhandled rejection: Node printed the stack and nothing else. The entry
// now says what failed and how to get lexicon back, stack under --debug only.
describe('a bundle whose lazy chunk is missing', () => {
  it('exits 1 with the reinstall step and no stack unless --debug', async () => {
    const split = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon entry split '));
    try {
      // bundleChildEntry makes one file, which can never lose a chunk; a split
      // build keeps index.ts's dynamic `import('./run.js')` as a real file.
      const { build } = await import('esbuild');
      await build({
        stdin: { contents: "import './src/cli/index.js';", resolveDir: path.resolve(fileURLToPath(new URL('..', import.meta.url))), sourcefile: 'child-entry.mts', loader: 'ts' },
        outdir: split,
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node20',
        splitting: true,
        banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
        legalComments: 'none',
        logLevel: 'silent',
      });
      const entry = path.join(split, 'stdin.js');
      const [runChunk] = (await fs.readdir(split)).filter((f) => /^run-.*\.js$/.test(f));
      expect(runChunk).toBeTruthy();
      await fs.rm(path.join(split, runChunk));
      const runBroken = (args: string[]) =>
        spawnSync(process.execPath, [entry, ...args], { cwd: split, env, encoding: 'utf8', timeout: 20_000 });
      const broken = runBroken(['list']);
      expect(broken.status).toBe(1);
      expect(broken.stderr).toContain('lexicon: ');
      expect(broken.stderr).toContain('lexicon could not start');
      expect(broken.stderr).toContain('npm i -g @ashlr/lexicon');
      expect(broken.stderr).not.toMatch(/\n\s+at /);
      const debug = runBroken(['list', '--debug']);
      expect(debug.status).toBe(1);
      expect(debug.stderr).toMatch(/\n\s+at /);
    } finally {
      await fs.rm(split, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});
