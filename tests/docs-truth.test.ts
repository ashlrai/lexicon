import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/mcp/server.js';
import { MCP_TOOLS } from '../web/lib/site.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (rel: string): string => readFileSync(path.join(root, rel), 'utf8');
const pkg = JSON.parse(read('package.json')) as { version: string; scripts: Record<string, string> };
const webPkg = JSON.parse(read('web/package.json')) as { scripts: Record<string, string> };

function runEntry(entry: string, args: string[], env: NodeJS.ProcessEnv): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, ['--import', 'tsx', entry, ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) throw res.error;
  return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
}

describe('docs truth: runnable quickstart and documented commands', () => {
  it('runs README quickstart, preview, and help/version commands in a temporary HOME', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'lexicon-docs-truth-'));
    const repoDir = path.join(home, 'repo');
    mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    const lexiconPath = path.join(home, '.config', 'lexicon', 'lexicon.yaml');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
    };
    delete env.LEXICON_PATH;
    delete env.LEXICON_CWD;
    delete env.LEXICON_TRUST_ALL;

    const cli = (args: string[]) => runEntry('src/cli/index.ts', ['--cwd', repoDir, ...args], env);
    const cliRaw = (args: string[]) => runEntry('src/cli/index.ts', args, env);
    const mcp = (args: string[]) => runEntry('src/mcp/server.ts', args, env);

    try {
      // Version and help flags for both binaries.
      const cliVer = cliRaw(['--version']);
      expect(cliVer.status).toBe(0);
      expect(cliVer.stdout.trim()).toBe(pkg.version);

      const cliHelp = cliRaw(['--help']);
      expect(cliHelp.status).toBe(0);
      expect(cliHelp.stdout).toContain('Usage: lexicon');

      const mcpVer = mcp(['--version']);
      expect(mcpVer.status).toBe(0);
      expect(mcpVer.stdout.trim()).toBe(pkg.version);

      const mcpHelp = mcp(['--help']);
      expect(mcpHelp.status).toBe(0);
      expect(mcpHelp.stdout).toContain('Usage: lexicon-mcp');

      // Safe dry-run / preview commands must leave the fresh HOME with no lexicon written.
      const setupPlan = cli(['setup', '--dry-run', '--json']);
      expect(setupPlan.status).toBe(0);
      expect(JSON.parse(setupPlan.stdout)).toMatchObject({ ok: true, plan: true });

      const sampleNorm = cli(['normalize', 'ask ashler to deploy kuber netties with post gressql', '--json']);
      expect(sampleNorm.status).toBe(0);
      expect(JSON.parse(sampleNorm.stdout)).toMatchObject({
        ok: true,
        changed: true,
        example: true,
        output: 'ask Ashlr.AI to deploy Kubernetes with PostgreSQL',
      });

      const sampleDiff = cli(['normalize', '--diff', 'ask ashler to deploy kuber netties with post gressql']);
      expect(sampleDiff.status).toBe(0);
      expect(sampleDiff.stdout.trim()).toBe('ask Ashlr.AI to deploy Kubernetes with PostgreSQL');
      expect(sampleDiff.stderr).toContain('"ashler" -> "Ashlr.AI"');

      const learnDry = cli(['learn', '--from', "it's Ashlr.AI not Ashler", '--dry-run', '--json']);
      expect(learnDry.status).toBe(0);
      expect(JSON.parse(learnDry.stdout)).toMatchObject({ ok: true, dryRun: true, heard: 'Ashler', meant: 'Ashlr.AI' });

      const doctorFix = cli(['doctor', '--fix', '--json']);
      expect(doctorFix.status).toBe(0);
      expect(JSON.parse(doctorFix.stdout)).toMatchObject({ mode: 'dry_run', outcome: null });

      for (const client of ['claude', 'cursor', 'codex']) {
        const preview = cli(['install', client, '--json']);
        expect(preview.status, client).toBe(0);
        expect(JSON.parse(preview.stdout), client).toMatchObject({
          ok: true,
          client,
          applied: false,
          written: [],
        });
      }

      expect(existsSync(lexiconPath)).toBe(false);

      // README Start here + scripted add flow inside the disposable HOME.
      const addBasic = cli(['add', 'Ashlr.AI', 'Ashler']);
      expect(addBasic.status).toBe(0);
      expect(existsSync(lexiconPath)).toBe(true);

      const quickNorm = cli(['normalize', 'ask Ashler to ship it', '--json']);
      expect(quickNorm.status).toBe(0);
      expect(JSON.parse(quickNorm.stdout)).toMatchObject({
        ok: true,
        changed: true,
        output: 'ask Ashlr.AI to ship it',
      });

      const addRich = cli(['add', 'Ashlr.AI', 'Ashler', 'Ashlar', 'Ashler AI', '--phonetic', 'ASH-ler', '--json']);
      expect(addRich.status).toBe(0);
      expect(JSON.parse(addRich.stdout)).toMatchObject({ ok: true });

      const termsRepeat = cli(['terms', 'add', 'Ashlr.AI', '--heard', 'Ashler', 'Ashlar', '--json']);
      expect(termsRepeat.status).toBe(0);
      expect(JSON.parse(termsRepeat.stdout)).toMatchObject({ ok: true, created: false, unchanged: true });

      // doctor --json always prints valid JSON with ready, summary and nextStep regardless of exit code.
      const doctor = cli(['doctor', '--json']);
      expect([0, 1]).toContain(doctor.status);
      const doc = JSON.parse(doctor.stdout) as Record<string, unknown>;
      expect(typeof doc.ready).toBe('boolean');
      expect(typeof doc.summary).toBe('string');
      expect(typeof doc.nextStep).toBe('string');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('docs truth: repository docs match live files, scripts, benchmarks and MCP surface', () => {
  it('does not document removed src/ambiguity code as present in contributor or wiki docs', () => {
    expect(existsSync(path.join(root, 'src/ambiguity'))).toBe(false);
    expect(read('CLAUDE.md')).not.toContain('src/ambiguity');
    expect(read('CONTRIBUTING.md')).not.toContain('src/ambiguity');
    const wiki = read('.devin/wiki.json');
    expect(wiki).not.toContain('src/ambiguity');
    expect(wiki).not.toContain('"Ambiguity engine"');
  });

  it('references only real npm scripts in root and docs markdown', () => {
    const rootScripts = new Set(Object.keys(pkg.scripts));
    const webScripts = new Set(Object.keys(webPkg.scripts));
    const mdFiles = [
      ...readdirSync(root).filter((f) => f.endsWith('.md') && f !== 'CHANGELOG.md'),
      ...readdirSync(path.join(root, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`),
    ];
    const invalid: string[] = [];
    for (const file of mdFiles) {
      const allowed = file === 'docs/LANDING.md' ? new Set([...rootScripts, ...webScripts]) : rootScripts;
      for (const match of read(file).matchAll(/\bnpm run ([a-zA-Z0-9:_-]+)/g)) {
        if (!allowed.has(match[1])) invalid.push(`${file}: npm run ${match[1]}`);
      }
    }
    expect(invalid).toEqual([]);
  });

  it('keeps docs/VOICE.md audio benchmark recall aligned with bench/audio/results.md', () => {
    const results = read('bench/audio/results.md');
    const rawRow = results.match(/^\| term recall, raw Whisper \| ([^|]+)\| ([^|]+)\| ([^|]+)\| ([^|]+)\|/m);
    const afterRow = results.match(/^\| term recall, after lexicon \| ([^|]+)\| ([^|]+)\| ([^|]+)\| ([^|]+)\|/m);
    expect(rawRow).not.toBeNull();
    expect(afterRow).not.toBeNull();
    const pct = (cell: string): number => Math.round(Number(cell.match(/(\d+\.\d+)%/)![1]));
    const baseRaw = pct(rawRow![1]);
    const basePrompt = pct(rawRow![2]);
    const smallRaw = pct(rawRow![3]);
    const smallPrompt = pct(rawRow![4]);
    const baseAfter = pct(afterRow![1]);
    const basePromptAfter = pct(afterRow![2]);
    const smallAfter = pct(afterRow![3]);
    const smallPromptAfter = pct(afterRow![4]);

    const voice = read('docs/VOICE.md');
    expect(voice).toContain(
      `\`base.en\`\nspelled ${baseRaw}% of lexicon terms right on its own, ${basePrompt}% with the prompt, ${basePromptAfter}% with prompt\nplus lexicon (${baseAfter}% with the lexicon but no prompt); \`small.en\` ${smallRaw}% / ${smallPrompt}% / ${smallPromptAfter}% (${smallAfter}%\nwith the lexicon but no prompt).`,
    );
  });

  it('keeps web/lib/site.ts MCP_TOOLS and web/lib/llms.ts doctor guidance aligned with the server', async () => {
    const server = createServer({ cwd: root });
    const client = new Client({ name: 'docs-truth', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(st);
      await client.connect(ct);
      const { tools } = await client.listTools();
      expect(MCP_TOOLS.map((t) => t.name)).toEqual(tools.map((t) => t.name));
    } finally {
      await client.close();
      await server.close();
    }

    const llms = read('web/lib/llms.ts');
    expect(llms).toContain('call \\`lexicon_doctor\\` and read \\`ready\\`');
  });

  it('keeps docs/ARCHITECTURE.md module map aligned with src/util and src/core files', () => {
    const arch = read('docs/ARCHITECTURE.md');
    const mapBlock = arch.split('## Module map')[1].split('```text')[1].split('```')[0];
    for (const dir of ['src/util', 'src/core']) {
      for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue;
        expect(mapBlock, `${dir}/${entry.name} missing from docs/ARCHITECTURE.md`).toContain(entry.name);
      }
    }
  });
});
