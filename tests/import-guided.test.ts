/**
 * `lexicon import --guided`: the wizard flow with a scripted prompter and a
 * temp global lexicon. The github source is faked at the exec seam; nothing
 * touches the real machine.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runImportGuided } from '../src/cli/cmd-import-guided.js';
import type { ImportGuidedDeps } from '../src/cli/cmd-import-guided.js';
import { getImportSource } from '../src/core/index.js';
import type { HarvestCandidate, ImportSourceDeps } from '../src/core/index.js';
import { makeIO, scripted } from './helpers.js';

function githubExec(file: string, args: readonly string[]): string {
  if (file !== 'gh') throw new Error(`unexpected exec ${file}`);
  const api = args[1] as string;
  if (args[0] === 'auth') return 'Logged in';
  if (api === 'user') return JSON.stringify({ login: 'masonwyatt23', name: 'Mason Wyatt' });
  if (api === 'user/orgs') return JSON.stringify([{ login: 'ashlrai' }]);
  if (api === 'orgs/ashlrai/members') return JSON.stringify([{ login: 'evan-d' }]);
  if (api === 'orgs/ashlrai/repos') return JSON.stringify([{ name: 'lexicon' }]);
  if (api === 'user/repos') return JSON.stringify([{ name: 'dotfiles', owner: { login: 'masonwyatt23' } }]);
  throw new Error(`unexpected gh api ${api}`);
}

let dir: string;
let globalPath: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'lexicon-guided-test-'));
  globalPath = path.join(dir, 'lexicon.yaml');
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function fakeDeps(overrides: Partial<ImportSourceDeps & ImportGuidedDeps> = {}): ImportGuidedDeps & { isInteractive: () => boolean } {
  return {
    platform: 'linux',
    home: dir,
    exists: () => false,
    readText: () => {
      throw new Error('unexpected read');
    },
    readDir: () => [],
    isDirectory: () => false,
    fileSize: () => undefined,
    exec: githubExec,
    isInteractive: () => false,
    ...overrides,
  };
}

describe('runImportGuided', () => {
  it('refuses non-interactive use without --yes or --dry-run', async () => {
    const io = makeIO();
    const code = await runImportGuided({ globalPath }, io, fakeDeps());
    expect(code).toBe(1);
    expect(io.err).toContain('--sources');
  });

  it('refuses --yes without --sources (the privacy rule)', async () => {
    const io = makeIO();
    const code = await runImportGuided({ yes: true, globalPath }, io, fakeDeps());
    expect(code).toBe(1);
    expect(io.err).toContain('--yes needs --sources');
  });

  // Catches: a plain --dry-run off a terminal was told "--yes needs --sources" though no --yes was passed.
  it('names the real reason when --dry-run runs off a terminal without --sources', async () => {
    const io = makeIO();
    const code = await runImportGuided({ dryRun: true, globalPath }, io, fakeDeps());
    expect(code).toBe(1);
    expect(io.err).toContain('not a terminal, so this run needs --sources');
    expect(io.err).not.toContain('--yes');
    expect(io.err).toContain('choose from contacts, calendar, github');
  });

  // Catches: --json refusals went to stderr only, leaving stdout empty for the script that asked for JSON.
  it('prints { ok: false, error } under --json when it refuses', async () => {
    const io = makeIO();
    expect(await runImportGuided({ json: true, globalPath }, io, fakeDeps())).toBe(1);
    expect(JSON.parse(io.out)).toEqual({ ok: false, error: expect.stringContaining('--json needs --sources'), nextStep: expect.stringContaining('--sources <list> --json') });
    const bad = makeIO();
    expect(await runImportGuided({ json: true, sources: 'carrier-pigeon', globalPath }, bad, fakeDeps())).toBe(1);
    expect(JSON.parse(bad.out)).toEqual({ ok: false, error: expect.stringContaining('unknown import source'), nextStep: expect.stringContaining('--sources') });
    const limit = makeIO();
    expect(await runImportGuided({ json: true, sources: 'github', limit: '-1', globalPath }, limit, fakeDeps())).toBe(1);
    expect(JSON.parse(limit.out)).toEqual({ ok: false, error: '--limit must be a non-negative integer, got "-1"', nextStep: expect.stringContaining('--limit 50') });
    // Every guided refusal also prints the step on a second `lexicon:` line, not only under --json.
    expect(limit.err.split('\n')[1]).toBe('lexicon: pass a whole number, for example: lexicon import --guided --sources <list> --limit 50 --json');
  });

  it('rejects an unknown source', async () => {
    const io = makeIO();
    const code = await runImportGuided({ dryRun: true, sources: 'carrier-pigeon', globalPath }, io, fakeDeps());
    expect(code).toBe(1);
    expect(io.err).toContain('unknown import source');
  });

  it('dry-run previews candidates and writes nothing', async () => {
    const io = makeIO();
    const code = await runImportGuided({ dryRun: true, sources: 'github', globalPath }, io, fakeDeps());
    expect(code).toBe(0);
    expect(io.out).toContain('Mason Wyatt');
    expect(io.out).toContain('dry run');
    expect(existsSync(globalPath)).toBe(false);
  });

  it('--json prints the candidate preview without writing', async () => {
    const io = makeIO();
    const code = await runImportGuided({ json: true, sources: 'github', globalPath }, io, fakeDeps());
    expect(code).toBe(0);
    const report = JSON.parse(io.out);
    expect(report.dryRun).toBe(true);
    expect(report.candidates.length).toBeGreaterThan(0);
    expect(report.candidates[0]).toHaveProperty('canonical');
    expect(report.candidates[0]).toHaveProperty('evidence');
    expect(existsSync(globalPath)).toBe(false);
  });

  it('--yes applies only selected ids from an unchanged preview', async () => {
    const preview = makeIO();
    expect(await runImportGuided({ json: true, sources: 'github', globalPath }, preview, fakeDeps())).toBe(0);
    const report = JSON.parse(preview.out);
    const selected = report.candidates.find((c: { canonical: string }) => c.canonical === 'Mason Wyatt');
    const io = makeIO();
    expect(await runImportGuided({ yes: true, sources: 'github', globalPath,
      previewId: report.previewId, accept: selected.id }, io, fakeDeps())).toBe(0);
    const text = readFileSync(globalPath, 'utf8');
    expect(text).toContain('Mason Wyatt');
    expect(text).toContain('import:github');
    expect(text).not.toContain('dotfiles');
  });

  it.each([{ yes: true }, { yes: true, json: true }, { dryRun: true }, { json: true }])(
    'rejects default sources before any availability probe or read: %j', async (flags) => {
      const exec = vi.fn(githubExec);
      const exists = vi.fn(() => false);
      const io = makeIO();
      expect(await runImportGuided({ ...flags, globalPath }, io, fakeDeps({ exec, exists }))).toBe(1);
      expect(exec).not.toHaveBeenCalled();
      expect(exists).not.toHaveBeenCalled();
      expect(existsSync(globalPath)).toBe(false);
    });

  it('refuses a write without candidate approval', async () => {
    const exec = vi.fn(githubExec);
    const io = makeIO();
    expect(await runImportGuided({ yes: true, json: true, sources: 'github', globalPath }, io, fakeDeps({ exec }))).toBe(1);
    expect(exec).not.toHaveBeenCalled();
    expect(existsSync(globalPath)).toBe(false);
  });

  it('refuses changed source contents after preview without writing', async () => {
    const io = makeIO();
    await runImportGuided({ json: true, sources: 'github', globalPath }, io, fakeDeps());
    const preview = JSON.parse(io.out);
    const changed = fakeDeps({ exec: (file, args) => args[1] === 'user' ?
      JSON.stringify({ login: 'changed-user', name: 'Changed Person' }) : githubExec(file, args) });
    const applied = makeIO();
    expect(await runImportGuided({ yes: true, sources: 'github', globalPath,
      previewId: preview.previewId, accept: preview.candidates[0].id }, applied, changed)).toBe(1);
    expect(applied.err).toMatch(/changed since preview/);
    expect(applied.err).toContain('lexicon: run the preview again for the new digest');
    expect(existsSync(globalPath)).toBe(false);
  });

  it('refuses candidate ids absent from the preview', async () => {
    const io = makeIO();
    await runImportGuided({ json: true, sources: 'github', globalPath }, io, fakeDeps());
    const preview = JSON.parse(io.out);
    const applied = makeIO();
    expect(await runImportGuided({ yes: true, sources: 'github', globalPath,
      previewId: preview.previewId, accept: '00'.repeat(32) }, applied, fakeDeps())).toBe(1);
    expect(applied.err).toMatch(/absent from the preview/);
    expect(existsSync(globalPath)).toBe(false);
  });

  it.each([undefined, 'calendar'])('interactive cancellation never probes sources before consent: %s', async (sources) => {
    const exec = vi.fn(() => '{}');
    const readDir = vi.fn(() => []);
    const exists = vi.fn(() => false);
    const p = { ...scripted([]), choose: async () => {
      expect(exec).not.toHaveBeenCalled();
      expect(readDir).not.toHaveBeenCalled();
      expect(exists).not.toHaveBeenCalled();
      return [];
    } };
    const code = await runImportGuided({ sources, globalPath }, makeIO(), fakeDeps({
      platform: 'darwin', exec, readDir, exists,
      isInteractive: () => true, createPrompter: () => p,
    }));
    expect(code).toBe(0);
    expect(exec).not.toHaveBeenCalled();
    expect(readDir).not.toHaveBeenCalled();
    expect(exists).not.toHaveBeenCalled();
    expect(existsSync(globalPath)).toBe(false);
  });

  it('interactive: choose sources, then approve each candidate', async () => {
    const io = makeIO();
    const p = scripted([
      [3], // sources checklist: github only
      'n', // first candidate: skip
      'a', // add all remaining
    ]);
    const code = await runImportGuided(
      { globalPath },
      io,
      fakeDeps({ isInteractive: () => true, createPrompter: () => p }),
    );
    expect(code).toBe(0);
    expect(p.asked.some((q) => q.includes('sources to import from'))).toBe(true);
    const text = readFileSync(globalPath, 'utf8');
    // Five github candidates, one skipped: four terms land in the lexicon.
    expect(text).toContain('import:github');
    expect(io.out).toContain('1 skipped');
    expect(io.out).toContain('4 new');
  });

  it('interactive selection probes only the chosen source after the checklist', async () => {
    const exec = vi.fn(githubExec);
    const readDir = vi.fn(() => []);
    const exists = vi.fn(() => false);
    const p = scripted([[3]]);
    const choose = p.choose.bind(p);
    p.choose = async (...args) => {
      expect(exec).not.toHaveBeenCalled();
      expect(readDir).not.toHaveBeenCalled();
      expect(exists).not.toHaveBeenCalled();
      return choose(...args);
    };
    expect(await runImportGuided({ globalPath, dryRun: true }, makeIO(), fakeDeps({
      platform: 'darwin', exec, readDir, exists,
      isInteractive: () => true, createPrompter: () => p,
    }))).toBe(0);
    expect(exec).toHaveBeenCalledWith('gh', ['auth', 'status']);
    expect(exec.mock.calls.every(([file]) => file === 'gh')).toBe(true);
    expect(readDir).not.toHaveBeenCalled();
    expect(exists).not.toHaveBeenCalled();
    expect(existsSync(globalPath)).toBe(false);
  });

  it('interactive: quitting writes only what was accepted', async () => {
    const io = makeIO();
    const p = scripted([
      [3], // sources checklist: github only
      'y', // first candidate: yes
      'q', // quit
    ]);
    const code = await runImportGuided(
      { globalPath },
      io,
      fakeDeps({ isInteractive: () => true, createPrompter: () => p }),
    );
    expect(code).toBe(0);
    const text = readFileSync(globalPath, 'utf8');
    expect(text).toContain('import:github');
    expect(io.out).toContain('1 new');
    expect(io.out).toContain('4 skipped');
  });

  it('shows mixed-source duplicate evidence in full before any approval', async () => {
    const candidate = (source: HarvestCandidate['source'], evidence: string[], count = 1): HarvestCandidate => ({
      canonical: 'Mason Wyatt', category: 'person', source, evidence, count,
      suggestedAliases: ['Mason Whyatt'],
    });
    vi.spyOn(getImportSource('calendar'), 'checkAvailable').mockResolvedValue({ available: true });
    vi.spyOn(getImportSource('calendar'), 'harvest').mockResolvedValue([
      candidate('import:calendar', ['calendar attendee', 'calendar organizer', 'calendar title', 'fourth calendar origin']),
    ]);
    vi.spyOn(getImportSource('github'), 'harvest').mockResolvedValue([
      candidate('import:github', ['GitHub profile name']),
      { ...candidate('import:github', ['GitHub repo']), canonical: 'Lexicon' },
    ]);
    const io = makeIO();
    const previewIO = makeIO();
    expect(await runImportGuided({ globalPath, sources: 'calendar,github', json: true }, previewIO, fakeDeps())).toBe(0);
    const preview = JSON.parse(previewIO.out);
    expect(preview.candidates).toHaveLength(2);
    expect(preview.candidates[0]).toMatchObject({
      canonical: 'Mason Wyatt', source: 'import:calendar', count: 2,
      evidence: ['calendar attendee', 'calendar organizer', 'calendar title', 'fourth calendar origin', 'GitHub profile name'],
      aliases: ['Mason Whyatt'],
    });
    const p = scripted([[2, 3], 'y', 'n']);
    const ask = p.ask.bind(p);
    p.ask = async (...args) => {
      expect(io.out).toContain('fourth calendar origin');
      expect(io.out).toContain('GitHub profile name');
      expect(io.out).toContain('Lexicon');
      expect(io.out).toContain('seen 2x');
      expect(io.out).toContain('Source: import:calendar (1 candidate)');
      expect(io.out).toContain('Source: import:github (1 candidate)');
      expect(io.out).toContain('repeated candidate: occurrences combined into one approval.');
      expect(io.out).toContain('Duplicate names are combined');
      expect(existsSync(globalPath)).toBe(false);
      return ask(...args);
    };
    expect(await runImportGuided({ globalPath }, io, fakeDeps({
      isInteractive: () => true, createPrompter: () => p,
    }))).toBe(0);
    expect(io.out).toContain('1 new');
    expect(io.out).toContain('1 skipped');
    const text = readFileSync(globalPath, 'utf8');
    expect(text.match(/canonical: Mason Wyatt/g)).toHaveLength(1);
    expect(text).not.toContain('canonical: Lexicon');
  });

  it('groups interleaved sources in a dry-run overview without writing', async () => {
    const candidates: HarvestCandidate[] = [
      { canonical: 'Alpha', category: 'person', source: 'import:calendar', count: 3, evidence: [], suggestedAliases: [] },
      { canonical: 'Beta', category: 'person', source: 'import:github', count: 2, evidence: [], suggestedAliases: [] },
      { canonical: 'Gamma', category: 'person', source: 'import:calendar', count: 1, evidence: [], suggestedAliases: [] },
    ];
    vi.spyOn(getImportSource('github'), 'harvest').mockResolvedValue(candidates);
    const io = makeIO();
    expect(await runImportGuided({ sources: 'github', dryRun: true, globalPath }, io, fakeDeps())).toBe(0);
    expect(io.out).toContain('Source: import:calendar (2 candidates)');
    expect(io.out.indexOf('Gamma')).toBeLessThan(io.out.indexOf('Source: import:github'));
    expect(io.out.match(/repeated candidate:/g)).toHaveLength(2);
    expect(existsSync(globalPath)).toBe(false);
  });

  it('an empty approved selection imports nothing from a nonempty preview', async () => {
    const previewIO = makeIO();
    expect(await runImportGuided({ sources: 'github', json: true, globalPath }, previewIO, fakeDeps())).toBe(0);
    const preview = JSON.parse(previewIO.out);
    const io = makeIO();
    expect(await runImportGuided({ sources: 'github', yes: true, json: true, globalPath,
      previewId: preview.previewId, accept: '' }, io, fakeDeps())).toBe(0);
    const report = JSON.parse(io.out);
    expect(report).toMatchObject({ added: 0, merged: 0, skipped: preview.candidates.length });
    expect(report.candidates.every((candidate: { accepted: boolean }) => !candidate.accepted)).toBe(true);
    expect(existsSync(globalPath)).toBe(false);
  });

  it.each(['q', 'n'])('declining every candidate with %s leaves an existing lexicon unchanged', async (answer) => {
    const original = '# keep this comment\nversion: 1\nterms: []\n';
    writeFileSync(globalPath, original);
    const p = scripted([[3], ...Array(5).fill(answer)]);
    expect(await runImportGuided({ globalPath }, makeIO(), fakeDeps({
      isInteractive: () => true, createPrompter: () => p,
    }))).toBe(0);
    expect(readFileSync(globalPath, 'utf8')).toBe(original);
  });

  it.each([false, true])('empty previews do not prompt for terms or write (json=%s)', async (json) => {
    vi.spyOn(getImportSource('github'), 'harvest').mockResolvedValue([]);
    const io = makeIO();
    const p = scripted([[1]]);
    expect(await runImportGuided({ globalPath, sources: 'github', json }, io, fakeDeps({
      isInteractive: () => true, createPrompter: () => p,
    }))).toBe(0);
    if (json) expect(JSON.parse(io.out).candidates).toEqual([]);
    else expect(io.out).toContain('no candidates found');
    expect(p.asked.filter((q) => q.includes('add?'))).toEqual([]);
    expect(existsSync(globalPath)).toBe(false);
  });

  it('reports unavailable sources and exits cleanly when none are usable', async () => {
    const io = makeIO();
    const code = await runImportGuided(
      { dryRun: true, sources: 'contacts,calendar', globalPath },
      io,
      fakeDeps(),
    );
    expect(code).toBe(0);
    expect(io.out).toContain('skipped');
    expect(io.out).toContain('no usable import source');
  });
});

/**
 * The review screen's edit keys, the --project trust gate and the refusals
 * that keep a non-interactive run explicit. Each pins what the user sees and
 * what lands on disk, never how the handler gets there.
 */
describe('runImportGuided review and guard rails', () => {
  const interactive = (answers: Parameters<typeof scripted>[0], overrides: Partial<ImportSourceDeps & ImportGuidedDeps> = {}) => {
    const p = scripted(answers);
    return { p, deps: fakeDeps({ isInteractive: () => true, createPrompter: () => p, ...overrides }) };
  };

  const oneCandidate = (): void => {
    vi.spyOn(getImportSource('github'), 'harvest').mockResolvedValue([
      { canonical: 'Mason Wyatt', category: 'person', source: 'import:github', count: 1, evidence: ['GitHub profile name'], suggestedAliases: ['Mason Wyat'] },
    ]);
  };

  it('e replaces the suggested aliases with the edited list and drops one that repeats the canonical', async () => {
    oneCandidate();
    const { p, deps } = interactive([[3], 'e', 'Mason Whyatt, mason wyatt, Mayson Wyatt', 'y']);
    const io = makeIO();
    expect(await runImportGuided({ globalPath }, io, deps)).toBe(0);
    // The edit prompt offers the current suggestions as its default.
    expect(p.defaults[p.asked.findIndex((q) => q.includes('aliases (comma-separated'))]).toBe('Mason Wyat');
    expect(io.out).toContain('aliases:  Mason Whyatt, Mayson Wyatt');
    const text = readFileSync(globalPath, 'utf8');
    expect(text).toContain('canonical: Mason Wyatt');
    expect(text).toContain('Mason Whyatt');
    expect(text).toContain('Mayson Wyatt');
    expect(text).not.toMatch(/- mason wyatt$/m);
    expect(text).not.toMatch(/- Mason Wyat$/m);
    expect(io.out).toContain('1 new');
  });

  it('c changes the category, asking again until the answer is a real category', async () => {
    oneCandidate();
    const { p, deps } = interactive([[3], 'c', 'spaceship', 'brand', 'y']);
    const io = makeIO();
    expect(await runImportGuided({ globalPath }, io, deps)).toBe(0);
    expect(p.asked.filter((q) => q.includes('category ('))).toHaveLength(2);
    expect(io.out).toContain('category: brand');
    const text = readFileSync(globalPath, 'utf8');
    expect(text).toMatch(/canonical: Mason Wyatt[\s\S]*?category: brand/);
  });

  it('--project refuses an untrusted project lexicon before any candidate is reviewed or harvested', async () => {
    const repo = path.join(dir, 'repo');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    const projectFile = path.join(repo, '.lexicon.yaml');
    const original = 'version: 1\nterms: []\n';
    writeFileSync(projectFile, original);
    const harvest = vi.spyOn(getImportSource('github'), 'harvest');
    const { p, deps } = interactive([[3]]);
    const io = makeIO();
    expect(await runImportGuided({ globalPath, project: true, cwd: repo }, io, deps)).toBe(1);
    expect(io.err).toMatch(/lexicon trust/);
    expect(io.err).toContain(`lexicon: review the file, then run: lexicon trust ${JSON.stringify(projectFile)}`);
    expect(harvest).not.toHaveBeenCalled();
    expect(p.asked.filter((q) => q.includes('add?'))).toEqual([]);
    expect(readFileSync(projectFile, 'utf8')).toBe(original);
    expect(existsSync(globalPath)).toBe(false);
  });

  it('refuses a --preview-id that is not a preview digest, before reading any source', async () => {
    const exec = vi.fn(githubExec);
    const io = makeIO();
    expect(await runImportGuided({ yes: true, json: true, sources: 'github', previewId: 'abc', accept: 'x', globalPath }, io, fakeDeps({ exec }))).toBe(1);
    expect(JSON.parse(io.out)).toMatchObject({ ok: false, error: '--preview-id must be the digest from the candidate preview.', nextStep: expect.stringContaining('lexicon import --guided --sources <list> --json') });
    expect(exec).not.toHaveBeenCalled();
    expect(existsSync(globalPath)).toBe(false);
  });

  it('off a terminal with --sources but no --dry-run, --json or --yes, refuses and says how to preview', async () => {
    const exec = vi.fn(githubExec);
    const io = makeIO();
    expect(await runImportGuided({ sources: 'github', globalPath }, io, fakeDeps({ exec }))).toBe(1);
    expect(io.err).toContain('not a terminal');
    expect(io.err).toContain('--json');
    expect(io.err).toContain('lexicon: run: lexicon import --guided --sources <list> --json');
    expect(exec).not.toHaveBeenCalled();
    expect(existsSync(globalPath)).toBe(false);
  });

  it('--json still prints a report naming why each chosen source was unusable', async () => {
    const io = makeIO();
    expect(await runImportGuided({ json: true, sources: 'contacts,calendar', globalPath }, io, fakeDeps())).toBe(0);
    const report = JSON.parse(io.out);
    expect(report.candidates).toEqual([]);
    const chosen = report.sources.filter((s: { id: string }) => s.id === 'contacts' || s.id === 'calendar');
    expect(chosen).toHaveLength(2);
    for (const s of chosen) expect(s).toMatchObject({ available: false, chosen: false, reason: expect.any(String) });
    const github = report.sources.find((s: { id: string }) => s.id === 'github');
    expect(github.reason).toContain('not selected');
    expect(existsSync(globalPath)).toBe(false);
  });

  it('a lexicon that does not parse fails the approved write with exit 1 and leaves the file as it was', async () => {
    const broken = 'version: 1\nterms: [\n';
    writeFileSync(globalPath, broken);
    const preview = makeIO();
    expect(await runImportGuided({ json: true, sources: 'github', globalPath }, preview, fakeDeps())).toBe(0);
    const { previewId, candidates } = JSON.parse(preview.out);
    const io = makeIO();
    expect(await runImportGuided({ yes: true, json: true, sources: 'github', globalPath, previewId, accept: candidates[0].id }, io, fakeDeps())).toBe(1);
    expect(JSON.parse(io.out)).toMatchObject({ ok: false, error: expect.any(String) });
    expect(readFileSync(globalPath, 'utf8')).toBe(broken);
  });
});
