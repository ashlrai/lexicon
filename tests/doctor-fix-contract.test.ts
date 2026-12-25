/**
 * The parts of docs/doctor-fix.md that tests/doctor-fix.test.ts does not pin:
 * the lines a person reads (preview, apply, manual items), the exit code when
 * an applied fix is skipped, backup names that are already taken, and the
 * files `--apply` must never touch (a symlinked state path and its target,
 * serve.json, a project lexicon). Real files in temp directories only.
 */
import { promises as fs, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runDoctorFix } from '../src/cli/doctor-fix.js';
import type { DoctorFixOptions } from '../src/cli/doctor-fix.js';
import { makeIO } from './helpers.js';

const VALID = 'version: 1\nterms:\n  - canonical: Ashlr.AI\n    aliases: [Ashler]\n';
const STAMP = '20261025T180000Z';

let tmp: string;
let dir: string;
let globalPath: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  // realpath: on macOS the temp directory is a symlink, and paths are printed resolved or not depending on the caller.
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-doctor-fix-contract-')));
  dir = path.join(tmp, 'cfg');
  globalPath = path.join(dir, 'lexicon.yaml');
  await fs.mkdir(dir, { recursive: true });
  env = { ...process.env, HOME: tmp, LEXICON_PATH: globalPath, XDG_CONFIG_HOME: path.join(tmp, 'xdg') };
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

interface Run {
  code: number;
  out: string;
  lines: string[];
}

async function doctorFix(opts: DoctorFixOptions = {}, now: () => Date = () => new Date('2026-10-25T18:00:00Z')): Promise<Run> {
  const io = makeIO();
  const code = await runDoctorFix({ fix: true, cwd: tmp, ...opts }, io, { env, home: tmp, now });
  expect(io.err).toBe('');
  return { code, out: io.out, lines: io.out.trimEnd().split('\n') };
}

async function names(): Promise<string[]> {
  return (await fs.readdir(dir)).sort();
}

describe('doctor --fix output', () => {
  it('previews each repair with its file, reason and effect, then how to apply', async () => {
    const hits = path.join(dir, 'hits.json');
    await fs.writeFile(hits, '{broken');
    const before = await names();
    const r = await doctorFix();
    expect(r.code).toBe(0);
    expect(r.lines[0]).toBe('doctor --fix (dry run, nothing written):');
    expect(r.lines[1]).toBe(`  would fix  create the missing global lexicon (empty, as lexicon init does): ${globalPath}`);
    expect(r.lines[2]).toMatch(/^ {2}would fix {2}move aside the hit counts \(hits\.json\), which is not valid JSON .*\(hit counts start over\): /);
    expect(r.lines[2].endsWith(hits)).toBe(true);
    expect(r.lines[3]).toBe('Run `lexicon doctor --fix --apply` to make these changes (each file is backed up first).');
    expect(r.lines).toHaveLength(4);
    expect(await names()).toEqual(before);
  });

  it('--apply prints a fixed line per repair and the backup it made', async () => {
    const pending = path.join(dir, 'pending-aliases.yaml');
    await fs.writeFile(pending, 'pending: {not: [a list\n');
    const r = await doctorFix({ apply: true });
    expect(r.code).toBe(0);
    expect(r.lines).toEqual([
      'doctor --fix --apply:',
      `  fixed   create the missing global lexicon (empty, as lexicon init does): ${globalPath}`,
      expect.stringMatching(/^ {2}fixed {3}move aside the pending corrections queue, which is not valid YAML: line 1: .* \(queued corrections are kept only in the backup\): /),
      `          backup: ${pending}.bak-${STAMP}`,
    ]);
    expect(r.lines[2].endsWith(pending)).toBe(true);
    // The queue is kept in the backup, byte for byte, and the original is gone.
    expect(await fs.readFile(`${pending}.bak-${STAMP}`, 'utf8')).toBe('pending: {not: [a list\n');
    expect(await names()).toEqual(['lexicon.yaml', 'parse-cache.json', `pending-aliases.yaml.bak-${STAMP}`]);
    expect((await doctorFix({ apply: true })).out).toBe('doctor --fix: nothing to repair\n');
  });

  it('says there is nothing to repair when everything is fine, in text and as JSON', async () => {
    await fs.writeFile(globalPath, VALID);
    for (const apply of [false, true]) {
      expect(await doctorFix({ apply })).toMatchObject({ code: 0, out: 'doctor --fix: nothing to repair\n' });
      const json = await doctorFix({ apply, json: true });
      expect(json.code).toBe(0);
      expect(JSON.parse(json.out)).toEqual({ mode: apply ? 'apply' : 'dry_run', plan: { fixes: [], report_only: [] }, outcome: null });
    }
    expect(await names()).toEqual(['lexicon.yaml']);
  });
});

describe('doctor --fix --apply when a fix no longer applies', () => {
  // The clock is read once, between the plan and the first fix: the moment a
  // person (or another process) can repair the file by hand.
  const repairedMeanwhile = (file: string) => () => {
    rmSync(file);
    return new Date('2026-10-25T18:00:00Z');
  };

  it('exits 1, prints the fix as skipped with the reason, and makes no backup', async () => {
    await fs.writeFile(globalPath, VALID);
    const trust = path.join(dir, 'trust.json');
    await fs.writeFile(trust, '{ not json');
    const r = await doctorFix({ apply: true }, repairedMeanwhile(trust));
    expect(r.code).toBe(1);
    expect(r.lines[0]).toBe('doctor --fix --apply:');
    expect(r.lines[1]).toMatch(/^ {2}skipped move aside the trust registry \(trust\.json\), which /);
    expect(r.lines[2]).toBe('          skipped: the file is fine or gone now');
    expect(r.lines).toHaveLength(3);
    expect(await names()).toEqual(['lexicon.yaml']);
  });

  it('--json exits 1 with applied: false and the message, beside the fixes that did apply', async () => {
    const trust = path.join(dir, 'trust.json');
    await fs.writeFile(trust, '{ not json');
    const r = await doctorFix({ apply: true, json: true }, repairedMeanwhile(trust));
    expect(r.code).toBe(1);
    const doc = JSON.parse(r.out) as { mode: string; outcome: { results: { fix: { kind: string }; applied: boolean; backup?: string; message?: string }[] } };
    expect(doc.mode).toBe('apply');
    expect(doc.outcome.results).toEqual([
      { fix: expect.objectContaining({ kind: 'create_global_lexicon' }), applied: true },
      { fix: expect.objectContaining({ kind: 'move_aside', target: 'trust', file: trust }), applied: false, message: 'skipped: the file is fine or gone now' },
    ]);
  });
});

describe('doctor --fix backups', () => {
  it('never writes over a backup name that is taken: -1, then -2', async () => {
    await fs.writeFile(globalPath, VALID);
    const hits = path.join(dir, 'hits.json');
    await fs.writeFile(`${hits}.bak-${STAMP}`, 'an earlier backup');
    await fs.writeFile(`${hits}.bak-${STAMP}-1`, 'another earlier backup');
    await fs.writeFile(hits, '{broken');
    const r = await doctorFix({ apply: true });
    expect(r.code).toBe(0);
    expect(r.lines).toContain(`          backup: ${hits}.bak-${STAMP}-2`);
    expect(await fs.readFile(`${hits}.bak-${STAMP}`, 'utf8')).toBe('an earlier backup');
    expect(await fs.readFile(`${hits}.bak-${STAMP}-1`, 'utf8')).toBe('another earlier backup');
    expect(await fs.readFile(`${hits}.bak-${STAMP}-2`, 'utf8')).toBe('{broken');
    await expect(fs.stat(hits)).rejects.toThrow();
  });

  // Catches: with every name taken the failure said only "no free backup name",
  // leaving the fix unmade and the cleanup unnamed.
  it('with every backup name taken, skips the fix and says which files to remove', async () => {
    const hits = path.join(dir, 'hits.json');
    await fs.writeFile(hits, '{broken');
    await fs.writeFile(`${hits}.bak-${STAMP}`, 'x');
    for (let n = 1; n < 100; n++) await fs.writeFile(`${hits}.bak-${STAMP}-${n}`, 'x');
    const r = await doctorFix({ apply: true });
    expect(r.code).toBe(1);
    expect(r.lines.join('\n')).toContain(`skipped: no free backup name beside ${hits} (100 backups made this second already exist) (remove the ones you no longer need (ls ${hits}.bak-*), then run lexicon doctor --fix --apply again)`);
    expect(await fs.readFile(hits, 'utf8')).toBe('{broken');
    expect((await fs.readdir(dir)).filter((f) => f.startsWith('hits.json.bak-'))).toHaveLength(100);
  });
});

describe('doctor --fix manual items', () => {
  it.skipIf(process.platform === 'win32')('reports a symlinked state file and moves neither the link nor its target', async () => {
    await fs.writeFile(globalPath, VALID);
    const target = path.join(tmp, 'elsewhere.json');
    await fs.writeFile(target, '{ not json');
    const trust = path.join(dir, 'trust.json');
    await fs.symlink(target, trust);
    const r = await doctorFix({ apply: true });
    expect(r.code).toBe(0);
    expect(r.lines).toEqual([
      'doctor --fix: nothing to repair',
      '  manual     the trust registry (trust.json) is a symlink, so it is not moved automatically; move it aside by hand',
    ]);
    expect((await fs.lstat(trust)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(target, 'utf8')).toBe('{ not json');
    expect(await names()).toEqual(['lexicon.yaml', 'trust.json']);

    const json = await doctorFix({ apply: true, json: true });
    expect(JSON.parse(json.out)).toMatchObject({ plan: { fixes: [], report_only: [{ code: 'trust_not_a_file', file: trust }] }, outcome: null });
  });

  it('never changes an unusable serve.json: it holds the pairing token', async () => {
    await fs.writeFile(globalPath, VALID);
    const serve = path.join(dir, 'serve.json');
    await fs.writeFile(serve, '{ not json');
    const r = await doctorFix({ apply: true });
    expect(r.code).toBe(0);
    expect(r.lines[0]).toBe('doctor --fix: nothing to repair');
    expect(r.lines[1]).toMatch(/^ {2}manual {5}serve\.json .*it holds the local API pairing token, so it is never changed here \(run: lexicon serve --uninstall && lexicon serve --install\)$/);
    expect(await fs.readFile(serve, 'utf8')).toBe('{ not json');
    expect(await names()).toEqual(['lexicon.yaml', 'serve.json']);
    const json = await doctorFix({ json: true });
    expect(JSON.parse(json.out)).toMatchObject({ plan: { fixes: [], report_only: [{ code: 'serve_config_unusable', file: serve }] } });
  });

  it('names a project lexicon that does not parse, still repairs the rest, and exits 0', async () => {
    const project = path.join(tmp, '.lexicon.yaml');
    await fs.writeFile(project, 'terms: [unclosed\n');
    await fs.mkdir(path.join(tmp, '.git'));
    const r = await doctorFix({ apply: true });
    expect(r.code).toBe(0);
    expect(r.lines[1]).toBe(`  fixed   create the missing global lexicon (empty, as lexicon init does): ${globalPath}`);
    expect(r.lines.at(-1)).toMatch(/^ {2}manual {5}the project lexicon does not parse or cannot be read; fix it by hand \(lexicon edit --project\): /);
    expect(await fs.readFile(project, 'utf8')).toBe('terms: [unclosed\n');
    const json = await doctorFix({ json: true });
    expect(JSON.parse(json.out)).toMatchObject({ plan: { fixes: [], report_only: [{ code: 'project_lexicon_unreadable', file: project }] } });
  });
});
