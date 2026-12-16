/**
 * The CLI as a first-time user meets it: no arguments, --help, a wrong or
 * missing word, `init` twice. Each case spawns the real CLI against a temp
 * HOME, never the real one.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SUBPROCESS_CONCURRENCY, execCli, prepareCliEntry } from './helpers.js';

vi.setConfig({ testTimeout: 30_000, maxConcurrency: SUBPROCESS_CONCURRENCY });

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let cliEntry: string;
let cleanupCli: () => void;

beforeAll(async () => {
  const prepared = await prepareCliEntry();
  cliEntry = prepared.entry;
  cleanupCli = prepared.cleanup;
});
afterAll(() => cleanupCli?.());

async function withHome(fn: (home: string, lexicon: (args: string[]) => ReturnType<typeof execCli>) => Promise<void>): Promise<void> {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'lexicon-first-run-')));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config') };
  delete env.LEXICON_PATH;
  delete env.LEXICON_TRUST_ALL;
  const lexicon = (args: string[]) => execCli(cliEntry, args, { cwd: repoRoot, env, timeout: 30_000 });
  try {
    await fn(home, lexicon);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

describe.concurrent('first run of the lexicon CLI', () => {
  // Catches: `lexicon` and `lexicon --help` listed 25 commands and never said
  // which one a new user runs first.
  it('the top-level help names lexicon setup as the place to start', async () => {
    await withHome(async (_home, lexicon) => {
      const [help, bare, addHelp] = await Promise.all([lexicon(['--help']), lexicon([]), lexicon(['add', '--help'])]);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain('Start here: lexicon setup (the guided first run), or lexicon add "Ashlr.AI" Ashler to add one term.');
      expect(help.stdout).toContain('Check an install: lexicon doctor');
      expect(bare.stderr).toContain('Start here: lexicon setup');
      // A command's own help does not repeat it.
      expect(addHelp.stdout).not.toContain('Start here');
    });
  }, 30_000);

  // Catches: `lexicon export --help` said only "cap the number of terms" for
  // --limit, so which terms survive the cap, and that csv/wispr count only
  // terms with an alias, was in the MCP description alone.
  it('export --help says which terms --limit keeps and the alias-row rule', async () => {
    await withHome(async (_home, lexicon) => {
      const help = await lexicon(['export', '--help']);
      expect(help.status).toBe(0);
      const flat = help.stdout.replace(/\s+/g, ' ');
      expect(flat).toContain('cap the number of terms, applied after --category, keeping the most hits first (at equal hits brand, person and product terms first, then canonical A to Z)');
      expect(flat).toContain('csv, wispr, superwhisper, macos and espanso (one row per alias) count only terms that have an alias');
    });
  }, 30_000);

  // Status runs the health report; other borrowed command names retain their hints.
  it('another tool\'s name for a command points at the lexicon command that does that job', async () => {
    await withHome(async (home, lexicon) => {
      const [status, version, json, typo, typoJson, nope] = await Promise.all([
        lexicon(['status', '--json', '--cwd', home]),
        lexicon(['version']),
        lexicon(['config', '--json', '--cwd', home]),
        lexicon(['stauts']),
        lexicon(['stauts', '--json']),
        lexicon(['definitely-not-a-command']),
      ]);
      expect(status.status).toBe(1);
      expect(status.stderr).toBe('');
      expect(JSON.parse(status.stdout)).toMatchObject({ schemaVersion: 1, ok: false, kind: 'ashlr.doctor' });
      expect(version.status).toBe(1);
      expect(version.stderr).toContain('(the version is: lexicon --version)');
      expect(json.status).toBe(1);
      expect(JSON.parse(json.stdout)).toEqual({
        ok: false,
        error: expect.stringContaining('lexicon path prints where the lexicon files are'),
        nextStep: 'see the usage: lexicon --help',
      });
      // A typo still gets commander's spelling suggestion, and a stranger nothing.
      expect(typo.status).toBe(1);
      expect(typo.stdout).toBe('');
      expect(typo.stderr).toContain('(Did you mean one of stats, status?)');
      expect(typoJson.status).toBe(1);
      expect(JSON.parse(typoJson.stdout)).toEqual({
        ok: false,
        error: expect.stringContaining('(Did you mean one of stats, status?)'),
        nextStep: 'see the usage: lexicon --help',
      });
      expect(nope.status).toBe(1);
      expect(nope.stderr).toContain("error: unknown command 'definitely-not-a-command'\n(use --help for usage)");
    });
  }, 60_000);

  // Catches: `lexicon -v` failed with "unknown option '-v'".
  it('-v alone prints the version, as --version does', async () => {
    await withHome(async (home, lexicon) => {
      const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { version: string };
      const [short, after] = await Promise.all([lexicon(['-v']), lexicon(['list', '-v', '--cwd', home])]);
      expect(short.status).toBe(0);
      expect(short.stdout.trim()).toBe(pkg.version);
      // Only alone: after a command it is still that command's (unknown) option.
      expect(after.status).toBe(1);
      expect(after.stderr).toContain("unknown option '-v'");
    });
  }, 30_000);

  // Catches: `lexicon add` with no term said only "missing required argument
  // 'canonical'", a word the user had never seen, with no example.
  it('add and remove with nothing to act on show an example command', async () => {
    await withHome(async (home, lexicon) => {
      const [add, remove, addJson] = await Promise.all([
        lexicon(['add', '--cwd', home]),
        lexicon(['remove', '--cwd', home]),
        lexicon(['add', '--json', '--cwd', home]),
      ]);
      expect(add.status).toBe(1);
      expect(add.stderr).toContain("error: missing required argument 'canonical'\n(e.g. lexicon add \"Ashlr.AI\" Ashler Ashlar; use lexicon add --help for usage)");
      expect(remove.status).toBe(1);
      expect(remove.stderr).toContain('(e.g. lexicon remove "Ashlr.AI", or lexicon remove "Ashlr.AI" --alias Ashler; lexicon list shows the terms');
      // The --json document is unchanged.
      expect(JSON.parse(addJson.stdout)).toEqual({
        ok: false,
        error: "missing required argument 'canonical'",
        nextStep: 'see the usage: lexicon add --help',
      });
    });
  }, 30_000);

  // Catches: `lexicon init` created an empty file and stopped, with no word of
  // what to do next; the second run said only "already exists".
  it('init names the next step once it creates the file, and only then', async () => {
    await withHome(async (home, lexicon) => {
      const globalPath = path.join(home, '.config', 'lexicon', 'lexicon.yaml');
      const first = await lexicon(['init', '--cwd', home]);
      expect(first.status).toBe(0);
      expect(first.stdout).toBe(
        `created global lexicon: ${globalPath}\nnext: add a term with lexicon add "Ashlr.AI" Ashler, or run lexicon setup for the guided first run\n`,
      );
      const [second, third] = await Promise.all([
        lexicon(['init', '--cwd', home]),
        lexicon(['init', '--json', '--cwd', home]),
      ]);
      expect(second.status).toBe(0);
      expect(second.stdout).toBe(`global lexicon already exists: ${globalPath}\n`);
      expect(JSON.parse(third.stdout)).toEqual({ ok: true, scope: 'global', path: globalPath, created: false });
    });
  }, 30_000);

  // Catches: the add/remove example also followed `unknown option '--bogus'`,
  // where an example of the right call answers nothing.
  it('an unknown option on add or remove names --help, not the example', async () => {
    await withHome(async (home, lexicon) => {
      const results = await Promise.all(['add', 'remove'].map(async (cmd) => ({ cmd, r: await lexicon([cmd, '--bogus', 'x', '--cwd', home]) })));
      for (const { cmd, r } of results) {
        expect(r.status).toBe(1);
        expect(r.stderr).toContain(`error: unknown option '--bogus'\n(use lexicon ${cmd} --help for usage)`);
        expect(r.stderr).not.toContain('e.g.');
      }
    });
  }, 30_000);

  // Catches: `lexicon pack add` with no name said only "missing required
  // argument 'name'" and "(use --help for usage)", not which names exist.
  it('pack add, remove and show with no name show an example and lexicon pack list', async () => {
    await withHome(async (home, lexicon) => {
      const [missing, unknown] = await Promise.all([
        Promise.all(['add', 'remove', 'show'].map(async (cmd) => ({ cmd, r: await lexicon(['pack', cmd, '--cwd', home]) }))),
        lexicon(['pack', 'add', '--bogus', '--cwd', home]),
      ]);
      for (const { cmd, r } of missing) {
        expect(r.status).toBe(1);
        expect(r.stderr).toContain(`error: missing required argument 'name'\n(e.g. lexicon pack ${cmd} developer; lexicon pack list shows`);
      }
      expect(unknown.stderr).toContain("error: unknown option '--bogus'\n(use lexicon pack add --help for usage)");
    });
  }, 30_000);
});
