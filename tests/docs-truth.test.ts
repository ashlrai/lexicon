import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      CODEX_HOME: path.join(home, '.codex'),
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

      // README: a missing lexicon is a failed check.
      const freshDoctor = cli(['doctor', '--json']);
      expect(freshDoctor.status).toBe(1);
      const freshDoctorDoc = JSON.parse(freshDoctor.stdout) as Record<string, unknown>;
      expect(freshDoctorDoc.ok).toBe(false);
      expect(freshDoctorDoc.ready).toBe(false);
      expect(String(freshDoctorDoc.nextStep)).toContain('lexicon setup');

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

      // docs/AGENTS.md: `lexicon install generic` prints the block to paste.
      const generic = cli(['install', 'generic', '--json']);
      expect(generic.status).toBe(0);
      const genericDoc = JSON.parse(generic.stdout) as Record<string, unknown>;
      expect(genericDoc).toMatchObject({ ok: true, client: 'generic', applied: false });
      expect(String(genericDoc.output)).toContain('"mcpServers"');
      expect(String(genericDoc.output)).toContain('lexicon');

      // COPY-PASTE.md and llms-full.txt: `terms add` with no --heard exits 1
      // with ok:false, error and nextStep, and writes nothing.
      const termsNoHeard = cli(['terms', 'add', 'Ashlr.AI', '--json']);
      expect(termsNoHeard.status).toBe(1);
      const termsNoHeardDoc = JSON.parse(termsNoHeard.stdout) as Record<string, unknown>;
      expect(termsNoHeardDoc.ok).toBe(false);
      expect(String(termsNoHeardDoc.error)).toContain('--heard');
      expect(termsNoHeardDoc.nextStep).toBeTruthy();

      // README: `--json=v1` wraps the usual --json payload in the versioned
      // envelope { schemaVersion: 1, ok, data }.
      const v1 = cli(['normalize', 'ask ashler to deploy kuber netties with post gressql', '--json=v1']);
      expect(v1.status).toBe(0);
      const v1doc = JSON.parse(v1.stdout) as { schemaVersion: number; ok: boolean; data: { changed: boolean; output: string } };
      expect(v1doc.schemaVersion).toBe(1);
      expect(v1doc.ok).toBe(true);
      expect(v1doc.data.changed).toBe(true);
      expect(v1doc.data.output).toBe('ask Ashlr.AI to deploy Kubernetes with PostgreSQL');

      // README: `lexicon export` with no format lists the formats.
      const exportList = cli(['export']);
      expect(exportList.status).toBe(0);
      expect(exportList.stdout).toContain('available formats');
      expect(exportList.stdout).toContain('wispr');
      expect(exportList.stdout).toContain('superwhisper');

      // README: the nine starter packs.
      const packs = cli(['pack', 'list', '--json']);
      expect(packs.status).toBe(0);
      const packDoc = JSON.parse(packs.stdout) as { ok: boolean; packs: { name: string }[] };
      expect(packDoc.ok).toBe(true);
      expect(packDoc.packs).toHaveLength(9);
      expect(packDoc.packs.map((p) => p.name)).toEqual(
        expect.arrayContaining(['developer', 'ai', 'voice-tools']),
      );

      // README review queue: `lexicon pending` lists the queued corrections.
      const pending = cli(['pending', '--json']);
      expect(pending.status).toBe(0);
      expect(JSON.parse(pending.stdout)).toMatchObject({ ok: true, pending: [] });

      // QUICKSTART: `lexicon stats` shows term counts and hits.
      const stats = cli(['stats', '--json']);
      expect(stats.status).toBe(0);
      expect(JSON.parse(stats.stdout)).toMatchObject({ ok: true, termCount: 0, aliasCount: 0 });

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

      // A valid lexicon can pass the checks with no agent integration ready.
      const noClientPath = path.join(home, 'empty-bin');
      mkdirSync(noClientPath);
      const noClientEnv = { ...env, PATH: noClientPath, Path: noClientPath };
      const unwired = runEntry('src/cli/index.ts', ['--cwd', repoDir, 'doctor', '--json'], noClientEnv);
      expect(unwired.status).toBe(0);
      expect(JSON.parse(unwired.stdout)).toMatchObject({ ok: true, ready: false });
      expect(JSON.parse(unwired.stdout).nextStep).toContain('lexicon install');

      // The README and FAQ examples save dictionaries the import command can read.
      for (const [format, filename] of [['wispr', 'wispr.csv'], ['superwhisper', 'replacements.json'], ['macos', 'replacements.plist']]) {
        const destination = path.join(home, filename);
        const exported = cli(['export', format, '--out', destination]);
        expect(exported.status, exported.stderr).toBe(0);
        const preview = cli(['import', destination, '--dry-run', '--json']);
        expect(preview.status, preview.stderr).toBe(0);
        expect(JSON.parse(preview.stdout)).toMatchObject({
          ok: true, format, dryRun: true,
          terms: [expect.objectContaining({ canonical: 'Ashlr.AI', aliases: expect.arrayContaining(['Ashler']) })],
        });
      }

      const addRich = cli(['add', 'Ashlr.AI', 'Ashler', 'Ashlar', 'Ashler AI', '--phonetic', 'ASH-ler', '--json']);
      expect(addRich.status).toBe(0);
      expect(JSON.parse(addRich.stdout)).toMatchObject({ ok: true });

      const termsRepeat = cli(['terms', 'add', 'Ashlr.AI', '--heard', 'Ashler', 'Ashlar', '--json']);
      expect(termsRepeat.status).toBe(0);
      expect(JSON.parse(termsRepeat.stdout)).toMatchObject({ ok: true, created: false, unchanged: true });

      // TRUST.md / README: a project .lexicon.yaml is skipped until reviewed,
      // `lexicon trust` asks on a terminal and is refused without one, and a
      // trusted file merges into normalize.
      const projectFile = path.join(repoDir, '.lexicon.yaml');
      writeFileSync(projectFile, 'version: 1\nterms:\n  - canonical: TestCo\n    aliases: [testco]\n');

      const untrusted = cli(['normalize', 'call testco now', '--json']);
      expect(untrusted.status).toBe(0);
      const untrustedDoc = JSON.parse(untrusted.stdout) as Record<string, unknown>;
      expect(untrustedDoc.output).toBe('call testco now');
      expect(untrustedDoc.projectTrust).toBe('untrusted');
      expect(String(untrustedDoc.skippedProject)).toContain('.lexicon.yaml');

      const trustRefused = cli(['trust', '--json']);
      expect(trustRefused.status).toBe(1);
      const trustRefusedDoc = JSON.parse(trustRefused.stdout) as Record<string, unknown>;
      expect(trustRefusedDoc.ok).toBe(false);
      expect(String(trustRefusedDoc.nextStep)).toContain('--yes');

      const trusted = cli(['trust', '--yes', '--json']);
      expect(trusted.status).toBe(0);
      expect(JSON.parse(trusted.stdout)).toMatchObject({ ok: true, result: 'trusted' });

      const mergedNorm = cli(['normalize', 'call testco now', '--json']);
      expect(mergedNorm.status).toBe(0);
      expect(JSON.parse(mergedNorm.stdout)).toMatchObject({ ok: true, output: 'call TestCo now' });

      const untrustedAgain = cli(['untrust', '--json']);
      expect(untrustedAgain.status).toBe(0);
      expect(JSON.parse(untrustedAgain.stdout)).toMatchObject({ ok: true, removed: true });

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
    // The design page for that module went with it: no index row or wiki note may point at it.
    expect(existsSync(path.join(root, 'docs/design/two-stage-correction.md'))).toBe(false);
    expect(read('docs/README.md')).not.toContain('two-stage-correction');
    expect(wiki).not.toContain('two-stage-correction');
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

  it('names only functions and constants in docs/CONTRACT.md that still exist in the source', () => {
    const sourceFiles: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(rel);
        else if (/\.(ts|tsx|mjs)$/.test(entry.name)) sourceFiles.push(rel);
      }
    };
    for (const dir of ['src', 'extension/src', 'scripts', 'web/lib']) walk(dir);
    const words = new Set<string>();
    for (const rel of sourceFiles) for (const w of read(rel).match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) words.add(w);
    // `name(` calls and UPPER_SNAKE constants, the two forms a rename or a removal leaves stale.
    const named = [...read('docs/CONTRACT.md').matchAll(/`(?:([a-z][A-Za-z0-9]{3,})\(|([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)`)/g)].map((m) => m[1] ?? m[2]!);
    const stale = [...new Set(named)].filter((n) => !words.has(n));
    expect(stale, 'named in docs/CONTRACT.md but absent from the source').toEqual([]);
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
