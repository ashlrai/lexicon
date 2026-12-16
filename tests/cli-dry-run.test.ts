/** CLI previews must be reachable through commander and preserve user files. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SUBPROCESS_CONCURRENCY, execCli, prepareCliEntry } from './helpers.js';

vi.setConfig({ testTimeout: 30_000, maxConcurrency: SUBPROCESS_CONCURRENCY });

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const seed = 'version: 1\nterms:\n  - canonical: Ashlr.AI\n    aliases: [Ashler, Ashlar]\n';
let cli: string;
let cleanupCli: () => void;

beforeAll(async () => {
  const prepared = await prepareCliEntry();
  cli = prepared.entry;
  cleanupCli = prepared.cleanup;
});
afterAll(() => cleanupCli?.());

function makeFixture() {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'lexicon-dry-run-')));
  const repo = path.join(home, 'repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const globalPath = path.join(home, '.config', 'lexicon', 'lexicon.yaml');

  async function lexicon(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      LEXICON_PATH: globalPath,
      ...extraEnv,
    };
    delete env.LEXICON_TRUST_ALL;
    const result = await execCli(cli, ['--cwd', repo, ...args], { cwd: repoRoot, env, timeout: 30_000 });
    expect(result.error).toBeUndefined();
    return result;
  }

  function seedGlobal(): void {
    mkdirSync(path.dirname(globalPath), { recursive: true });
    writeFileSync(globalPath, seed);
  }

  async function preview(args: string[]) {
    const result = await lexicon([...args, '--dry-run', '--json']);
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as Record<string, unknown>;
  }

  /** Include directories and timestamps: rewriting identical bytes is still a write. */
  function snapshot(): Record<string, unknown> {
    return Object.fromEntries(readdirSync(home, { recursive: true, encoding: 'utf8' }).sort().map((name) => {
      const file = path.join(home, name);
      const stat = statSync(file);
      return [name, stat.isDirectory() ? 'directory' : { bytes: readFileSync(file).toString('hex'), mtime: stat.mtimeMs, mode: stat.mode }];
    }));
  }

  function cleanup(): void {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }

  return { home, repo, globalPath, lexicon, seedGlobal, preview, snapshot, cleanup };
}

async function withFixture(fn: (f: ReturnType<typeof makeFixture>) => Promise<void>): Promise<void> {
  const f = makeFixture();
  try {
    await fn(f);
  } finally {
    f.cleanup();
  }
}

const mutations = [
  ['init'],
  ['add', 'Ashlr.AI', 'Ashley our AI'],
  ['remove', 'Ashlr.AI'],
  ['learn', 'Ashlar', 'Ashlr.AI'],
  ['remove', 'Ashlr.AI', '--alias', 'Ashler'],
  ['untrust', '.lexicon.yaml'],
  ['pack', 'add', 'developer'],
];

describe.concurrent('dry-run-everywhere filesystem guarantee', () => {
  it.each(['add', 'remove', 'learn'])('documents %s --dry-run consistently with CLI help', async (command) => {
    await withFixture(async ({ lexicon }) => {
      const help = await lexicon([command, '--help']);
      expect(help.status, help.stderr).toBe(0);
      expect(help.stdout).toMatch(/--dry-run\s+[^\n]*(?:\n\s+write nothing|write nothing)/);
      const contract = readFileSync(path.join(repoRoot, 'docs', 'CONTRACT.md'), 'utf8');
      const row = contract.split('\n').find((line) => line.startsWith(`  | \`${command}\` |`));
      expect(row).toBeDefined();
      expect(row).toMatch(/(?:No lexicon|Lexicons).*persistent state.*(?:changed|created or changed)/);
    });
  });

  it('learn --from --project previews without changing the lexicon or sidecars', async () => {
    await withFixture(async ({ repo, lexicon, snapshot }) => {
      const projectPath = path.join(repo, '.lexicon.yaml');
      const before = snapshot();
      const result = await lexicon(['learn', '--from', "it's Ashlr.AI not Ashlerr", '--project', '--dry-run', '--json']);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, dryRun: true, created: true, aliasAdded: true, path: projectPath });
      expect(snapshot()).toEqual(before);
    });
  });

  it.each(mutations.map((args) => [args.join(' '), args] as const))('%s preserves a cold cache and every existing file', async (_name, args) => {
    await withFixture(async ({ repo, globalPath, seedGlobal, lexicon, preview, snapshot }) => {
      seedGlobal();
      // Above the global parse cache threshold, without populating any cache.
      writeFileSync(globalPath, seed + '\n# ' + 'padding '.repeat(1200) + '\n');
      writeFileSync(path.join(repo, '.lexicon.yaml'), seed);
      const trusted = await lexicon(['trust', '--yes']);
      expect(trusted.status, trusted.stderr).toBe(0);
      const before = snapshot();
      const plan = await preview([...args]);
      expect(plan).toMatchObject(args[0] === 'pack'
        ? [{ dryRun: true, added: expect.any(Number), path: globalPath }]
        : { ok: true, dryRun: true });
      expect(snapshot()).toEqual(before);
    });
  });

  it.each(mutations.map((args) => [args.join(' '), args] as const))('%s creates no files in a fresh home', async (_name, args) => {
    await withFixture(async ({ lexicon, snapshot }) => {
      const before = snapshot();
      const result = await lexicon([...args, '--dry-run', '--json']);
      expect(result.status, result.stderr).toBe(args[0] === 'remove' ? 1 : 0);
      expect(JSON.parse(result.stdout)).toMatchObject(args[0] === 'pack' ? [{ dryRun: true }] : { dryRun: true });
      expect(snapshot()).toEqual(before);
    });
  });
});

describe.concurrent('CLI dry-run previews', () => {
  it('advertises the preview flag on every newly supported command', async () => {
    await withFixture(async ({ lexicon }) => {
      const results = await Promise.all(['init', 'harvest', 'export', 'review', 'edit'].map((command) => lexicon([command, '--help'])));
      for (const result of results) {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('--dry-run');
      }
    });
  });

  it('init plans missing global and project files without creating or trusting them', async () => {
    await withFixture(async ({ repo, globalPath, lexicon, preview }) => {
      const projectPath = path.join(repo, '.lexicon.yaml');
      const [globalPlan, projectPlan] = await Promise.all([preview(['init']), preview(['init', '--project'])]);
      expect(globalPlan).toMatchObject({ ok: true, created: true, dryRun: true, path: globalPath });
      expect(projectPlan).toMatchObject({ ok: true, created: true, dryRun: true, path: projectPath, trust: 'trusted' });
      for (const file of [globalPath, projectPath, path.join(path.dirname(globalPath), 'trust.json')]) {
        expect(existsSync(file)).toBe(false);
      }
      const applied = await lexicon(['init', '--project', '--json']);
      expect(applied.status, applied.stderr).toBe(0);
      expect(existsSync(projectPath)).toBe(true);
      const before = readFileSync(projectPath, 'utf8');
      expect(await preview(['init', '--project'])).toMatchObject({ ok: true, created: false, dryRun: true, trust: 'trusted' });
      expect(readFileSync(projectPath, 'utf8')).toBe(before);
    });
  });

  it('add previews new and merged terms without creating or replacing the lexicon', async () => {
    await withFixture(async ({ globalPath, seedGlobal, lexicon, preview }) => {
      expect(await preview(['add', 'Ashlr.AI', 'Ashler'])).toMatchObject({ ok: true, created: true, dryRun: true, term: { canonical: 'Ashlr.AI', aliases: ['Ashler'] } });
      expect(existsSync(globalPath)).toBe(false);
      seedGlobal();
      expect(await preview(['add', 'Ashlr.AI', 'Ashley our AI'])).toMatchObject({ ok: true, created: false, dryRun: true, term: { aliases: ['Ashler', 'Ashlar', 'Ashley our AI'] } });
      expect(readFileSync(globalPath, 'utf8')).toBe(seed);
      const applied = await lexicon(['add', 'Ashlr.AI', 'Ashley our AI', '--json']);
      expect(applied.status, applied.stderr).toBe(0);
      expect(JSON.parse(applied.stdout).term.aliases).toEqual(['Ashler', 'Ashlar', 'Ashley our AI']);
    });
  });

  it('add --dry-run reports the intended addition without changing an existing lexicon', async () => {
    await withFixture(async ({ seedGlobal, lexicon, snapshot }) => {
      seedGlobal();
      const before = snapshot();
      const result = await lexicon(['add', 'QuasarBridge', 'quasar bridge', 'quasar breach', '--dry-run']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).toContain('would create QuasarBridge (global)');
      expect(result.stdout).toContain('aliases: quasar bridge, quasar breach');
      expect(result.stdout).toContain('nothing was written');
      expect(snapshot()).toEqual(before);
    });
  });

  it('add previews a project merge without re-pinning trust', async () => {
    await withFixture(async ({ repo, lexicon, snapshot }) => {
      const projectPath = path.join(repo, '.lexicon.yaml');
      writeFileSync(projectPath, seed);
      const trusted = await lexicon(['trust', '--yes']);
      expect(trusted.status, trusted.stderr).toBe(0);
      const before = snapshot();

      const merged = await lexicon(['add', 'Ashlr.AI', 'Ashley our AI', '--project', '--dry-run']);
      expect(merged.status, merged.stderr).toBe(0);
      expect(merged.stdout).toContain(`would merge Ashlr.AI (project) in ${projectPath}; nothing was written\n`);
      expect(merged.stdout).toContain('aliases: Ashler, Ashlar, Ashley our AI\n');
      expect(merged.stdout).toContain(`a real run also re-pins the project lexicon's trust (${projectPath})`);
      expect(snapshot()).toEqual(before);
    });
  });

  it('add previews an unchanged project term without re-pinning trust', async () => {
    await withFixture(async ({ repo, lexicon, preview, snapshot }) => {
      const projectPath = path.join(repo, '.lexicon.yaml');
      writeFileSync(projectPath, seed);
      const trusted = await lexicon(['trust', '--yes']);
      expect(trusted.status, trusted.stderr).toBe(0);
      const before = snapshot();

      const [unchanged, jsonPlan] = await Promise.all([
        lexicon(['add', 'Ashlr.AI', 'Ashler', '--project', '--dry-run']),
        preview(['add', 'Ashlr.AI', 'Ashler', '--project']),
      ]);
      expect(unchanged.status, unchanged.stderr).toBe(0);
      expect(unchanged.stdout).toContain('Nothing was added: "Ashlr.AI" already has every alias and field given.');
      expect(unchanged.stdout).toContain('aliases: Ashler, Ashlar\n');
      expect(jsonPlan).toMatchObject({
        ok: true, created: false, unchanged: true, dryRun: true, scope: 'project', path: projectPath,
        term: { canonical: 'Ashlr.AI', aliases: ['Ashler', 'Ashlar'] }, suggested: [],
      });
      expect(snapshot()).toEqual(before);
    });
  });

  it.each([
    { heard: 'cooper netties', meant: 'Kubernetes', action: 'new term', aliases: ['cooper netties', 'Cubernetes'], created: true },
    { heard: 'Ashlur', meant: 'Ashlr.AI', action: 'alias added', aliases: ['Ashler', 'Ashlar', 'Ashlur'], created: false },
  ])('learn previews a $action without changing persisted data', async ({ heard, meant, action, aliases, created }) => {
    await withFixture(async ({ globalPath, seedGlobal, lexicon, preview, snapshot }) => {
      seedGlobal();
      const before = snapshot();
      const [result, jsonPlan] = await Promise.all([
        lexicon(['learn', heard, meant, '--dry-run']),
        preview(['learn', heard, meant]),
      ]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).toBe(`would learn ${heard} -> ${meant} (${action}) in ${globalPath}; nothing was written\naliases: ${aliases.join(', ')}\n`);
      expect(jsonPlan).toMatchObject({
        ok: true, dryRun: true, heard, meant, created, aliasAdded: true, path: globalPath,
        term: { canonical: meant, aliases },
      });
      expect(snapshot()).toEqual(before);
    });
  });

  it('remove previews a whole term or one alias while preserving the file', async () => {
    await withFixture(async ({ globalPath, seedGlobal, lexicon, preview }) => {
      seedGlobal();
      const [whole, alias, missing] = await Promise.all([
        preview(['remove', 'Ashlr.AI']),
        preview(['remove', 'Ashlr.AI', '--alias', 'Ashler']),
        lexicon(['remove', 'Missing', '--dry-run', '--json']),
      ]);
      expect(whole).toMatchObject({ ok: true, removed: true, dryRun: true });
      expect(alias).toMatchObject({ ok: true, removed: true, dryRun: true, aliases: ['Ashlar'] });
      expect(missing.status).toBe(1);
      expect(JSON.parse(missing.stdout)).toMatchObject({ ok: false, removed: false, dryRun: true });
      expect(readFileSync(globalPath, 'utf8')).toBe(seed);
    });
  });

  it('untrust reports the intended removal without changing trust data', async () => {
    await withFixture(async ({ repo, globalPath, lexicon, preview, snapshot }) => {
      const projectPath = path.join(repo, '.lexicon.yaml');
      const registryPath = path.join(path.dirname(globalPath), 'trust.json');
      writeFileSync(projectPath, seed);
      const trusted = await lexicon(['trust', '--yes']);
      expect(trusted.status, trusted.stderr).toBe(0);
      const before = snapshot();
      const registry = readFileSync(registryPath, 'utf8');

      const [planned, jsonPlan] = await Promise.all([
        lexicon(['untrust', '--dry-run']),
        preview(['untrust']),
      ]);
      expect(planned.status, planned.stderr).toBe(0);
      expect(planned.stderr).toBe('');
      expect(planned.stdout).toBe(`would untrust ${projectPath}; it would no longer be merged\n`);
      expect(jsonPlan).toEqual({
        ok: true, plan: true, action: 'untrust', path: projectPath, removed: true, dryRun: true,
        registry: registryPath, summary: `would untrust ${projectPath}; it would no longer be merged`,
      });
      expect(snapshot()).toEqual(before);
      expect(readFileSync(registryPath, 'utf8')).toBe(registry);

      const applied = await lexicon(['untrust', '--json']);
      expect(applied.status, applied.stderr).toBe(0);
      expect(JSON.parse(applied.stdout)).toMatchObject({ action: 'untrust', path: projectPath, removed: true });
      expect(readFileSync(registryPath, 'utf8')).not.toBe(registry);
    });
  });

  it('untrust previews an absent pin without creating a registry', async () => {
    await withFixture(async ({ repo, globalPath, preview, snapshot }) => {
      const projectPath = path.join(repo, '.lexicon.yaml');
      const registryPath = path.join(path.dirname(globalPath), 'trust.json');
      writeFileSync(projectPath, seed);
      const before = snapshot();
      const result = await preview(['untrust']);
      expect(result).toMatchObject({
        ok: true, action: 'untrust', path: projectPath, removed: false, dryRun: true,
        registry: registryPath, summary: `${projectPath} was not trusted; nothing to do`,
      });
      expect(snapshot()).toEqual(before);
      expect(existsSync(registryPath)).toBe(false);
    });
  });

  it.each(['global', 'project'] as const)('built-in pack previews preserve %s state and report independent results', async (scope) => {
    await withFixture(async ({ repo, globalPath, seedGlobal, lexicon, snapshot }) => {
      const flags = scope === 'project' ? ['--project'] : [];
      const target = scope === 'project' ? path.join(repo, '.lexicon.yaml') : globalPath;
      if (scope === 'project') {
        writeFileSync(target, seed);
        const trusted = await lexicon(['trust', '--yes']);
        expect(trusted.status, trusted.stderr).toBe(0);
      } else {
        seedGlobal();
      }
      const before = snapshot();
      const [text, result] = await Promise.all([
        lexicon(['pack', 'add', 'developer', ...flags, '--dry-run']),
        lexicon(['pack', 'add', 'developer', 'developer', ...flags, '--dry-run', '--json']),
      ]);
      expect(text.status, text.stderr).toBe(0);
      expect(text.stdout).toMatch(/would install developer .*: \d+ added, \d+ merged into /);
      expect(text.stdout).toContain(`${target}; nothing was written`);
      expect(result.status, result.stderr).toBe(0);
      const plans = JSON.parse(result.stdout);
      expect(plans).toHaveLength(2);
      expect(plans[0]).toMatchObject({ pack: { name: 'developer' }, added: expect.any(Number), merged: expect.any(Number), path: target, scope, alreadyInstalled: false, dryRun: true });
      expect(plans[1]).toEqual(plans[0]);
      expect(snapshot()).toEqual(before);

      const applied = await lexicon(['pack', 'add', 'developer', ...flags, '--json']);
      expect(applied.status, applied.stderr).toBe(0);
      const { ok, dryRun, plan, ...expected } = plans[0];
      expect(ok).toBe(true);
      expect(dryRun).toBe(true);
      expect(plan).toBe(true);
      expect(JSON.parse(applied.stdout)[0]).toEqual(expected);
      const installed = snapshot();
      const again = await lexicon(['pack', 'add', 'developer', ...flags, '--dry-run', '--json']);
      expect(again.status, again.stderr).toBe(0);
      expect(JSON.parse(again.stdout)[0]).toMatchObject({ alreadyInstalled: true, dryRun: true, path: target, scope });
      expect(snapshot()).toEqual(installed);
    });
  });

  it.each([
    { args: ['remove', 'Ashlr.AI'], message: 'would remove Ashlr.AI from', suffix: '' },
    { args: ['remove', 'Ashlr.AI', '--alias', 'Ashler'], message: 'would remove alias Ashler from Ashlr.AI in', suffix: 'aliases: Ashlar\n' },
  ])('remove reports the intended change without writing: $message', async ({ args, message, suffix }) => {
    await withFixture(async ({ globalPath, seedGlobal, lexicon, preview, snapshot }) => {
      seedGlobal();
      const before = snapshot();
      const [planned, proposal] = await Promise.all([
        lexicon([...args, '--dry-run']),
        preview(args),
      ]);
      expect(planned.status, planned.stderr).toBe(0);
      expect(planned.stdout).toBe(`${message} ${globalPath}\n${suffix}`);
      expect(planned.stderr).toBe('');
      expect(proposal).toMatchObject({ ok: true, canonical: 'Ashlr.AI', removed: true, dryRun: true });
      expect(snapshot()).toEqual(before);

      const applied = await lexicon([...args, '--json']);
      expect(applied.status, applied.stderr).toBe(0);
      const { dryRun, plan, ...expected } = proposal;
      expect(dryRun).toBe(true);
      expect(plan).toBe(true);
      expect(JSON.parse(applied.stdout)).toEqual(expected);
      expect(readFileSync(globalPath, 'utf8')).not.toBe(seed);
    });
  });

  it.each(['project', 'global'] as const)('remove --dry-run reports the %s copy while preserving both lexicons', async (scope) => {
    await withFixture(async ({ repo, globalPath, seedGlobal, lexicon, snapshot }) => {
      seedGlobal();
      const projectPath = path.join(repo, '.lexicon.yaml');
      writeFileSync(projectPath, seed);
      const trusted = await lexicon(['trust', '--yes']);
      expect(trusted.status, trusted.stderr).toBe(0);
      const before = snapshot();
      const target = scope === 'project' ? projectPath : globalPath;
      const other = scope === 'project' ? globalPath : projectPath;
      const flags = scope === 'global' ? ['--global'] : [];

      const planned = await lexicon(['remove', 'ashlr.ai', ...flags, '--dry-run']);
      expect(planned.status, planned.stderr).toBe(0);
      expect(planned.stderr).toBe('');
      expect(planned.stdout).toContain(`would remove Ashlr.AI from ${target}\n`);
      expect(planned.stdout).toContain(`still in the ${scope === 'project' ? 'global' : 'project'} lexicon (${other})`);
      expect(snapshot()).toEqual(before);

      const applied = await lexicon(['remove', 'ashlr.ai', ...flags]);
      expect(applied.status, applied.stderr).toBe(0);
      expect(applied.stdout).toContain(`removed Ashlr.AI from ${target}\n`);
      expect(readFileSync(target, 'utf8')).not.toBe(seed);
      expect(readFileSync(other, 'utf8')).toBe(seed);
    });
  });

  it('project previews retain the untrusted-file refusal and do not pin content', async () => {
    await withFixture(async ({ repo, globalPath, lexicon }) => {
      const projectPath = path.join(repo, '.lexicon.yaml');
      writeFileSync(projectPath, seed);
      const cases = [['add', 'NewName', 'new name', '--project'], ['remove', 'Ashlr.AI', '--project'], ['learn', 'Ashlur', 'Ashlr.AI', '--project'], ['harvest', '--add', '--yes']];
      const results = await Promise.all(cases.map((args) => lexicon([...args, '--dry-run', '--json'])));
      for (const result of results) {
        expect(result.status).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({ ok: false });
        expect(result.stderr).not.toContain('unknown option');
      }
      expect(readFileSync(projectPath, 'utf8')).toBe(seed);
      expect(existsSync(path.join(path.dirname(globalPath), 'trust.json'))).toBe(false);
    });
  });

  it('harvest plans project additions and a real run adds the same candidates', async () => {
    await withFixture(async ({ repo, globalPath, lexicon }) => {
      writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'quasarbridge', dependencies: { 'turbovector': '1.0.0' } }));
      const result = await lexicon(['harvest', '--add', '--yes', '--dry-run', '--full']);
      expect(result.status, result.stderr).toBe(0);
      const plan = JSON.parse(result.stdout);
      expect(plan).toMatchObject({ ok: true, dryRun: true, created: expect.any(Number), path: path.join(repo, '.lexicon.yaml') });
      expect(plan.created).toBeGreaterThan(0);
      expect(existsSync(plan.path)).toBe(false);
      expect(existsSync(path.join(path.dirname(globalPath), 'trust.json'))).toBe(false);
      const applied = await lexicon(['harvest', '--add', '--yes', '--full']);
      expect(applied.status, applied.stderr).toBe(0);
      expect(JSON.parse(applied.stdout).created).toBe(plan.created);
      expect(existsSync(plan.path)).toBe(true);
    });
  });

  it('export reports bytes and path without replacing an existing output', async () => {
    await withFixture(async ({ home, globalPath, seedGlobal, lexicon, preview }) => {
      seedGlobal();
      const out = path.join(home, 'terms.json');
      writeFileSync(out, 'preserve this export\n');
      const plan = await preview(['export', 'json', '--out', out]);
      expect(plan).toMatchObject({ ok: true, format: 'json', terms: 1, bytes: expect.any(Number), path: out, dryRun: true });
      expect(readFileSync(out, 'utf8')).toBe('preserve this export\n');
      const applied = await lexicon(['export', 'json', '--out', out, '--json']);
      expect(applied.status, applied.stderr).toBe(0);
      expect(Buffer.byteLength(readFileSync(out, 'utf8'))).toBe(plan.bytes);
      expect(readFileSync(globalPath, 'utf8')).toBe(seed);
    });
  });

  it('edit never launches the configured editor, and review retains its noninteractive refusal', async () => {
    await withFixture(async ({ home, globalPath, seedGlobal, lexicon }) => {
      const marker = path.join(home, 'editor-ran');
      const editor = path.join(home, 'editor.mjs');
      writeFileSync(editor, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran');`);
      const env = { VISUAL: `"${process.execPath}" "${editor}"` };
      const missing = await lexicon(['edit', '--dry-run'], env);
      expect(missing.status, missing.stderr).toBe(0);
      expect(missing.stdout).toContain('would create');
      expect(existsSync(globalPath)).toBe(false);
      seedGlobal();
      const [existing, review] = await Promise.all([
        lexicon(['edit', '--dry-run'], env),
        lexicon(['review', '--dry-run', '--json']),
      ]);
      expect(existing.status, existing.stderr).toBe(0);
      expect(existing.stdout).toContain('would open');
      expect(existsSync(marker)).toBe(false);
      expect(review.status).toBe(1);
      expect(JSON.parse(review.stdout)).toMatchObject({ ok: false, error: 'review is interactive and has no --json output' });
      expect(readFileSync(globalPath, 'utf8')).toBe(seed);
    });
  });
});
