/**
 * Handshake conformance kit: validates `lexicon --ashlr-handshake --json`
 * against the Ashlr handshake v1 contract vendored from ashlr-stack
 * (tests/contract/, pinned by sha256, no network fetch), and runs the argv
 * mapped to every gated capability lexicon advertises.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Contract, checkDoctor, checkGatedRun, checkHandshake, gatedFor } from './contract/handshake-conformance.js';
import { SUBPROCESS_CONCURRENCY, execCli, prepareCliEntry } from './helpers.js';

vi.setConfig({ maxConcurrency: SUBPROCESS_CONCURRENCY });

const PINNED_SHA256 = '1f6679138a048f6882eb33f84ab2894b54e51898f887a5cb9c19cc9731c5c171';
const contractPath = path.join('tests', 'contract', 'ashlr-handshake.v1.json');
const raw = readFileSync(contractPath);
const contract = JSON.parse(raw.toString('utf8')) as Contract;

let cliEntry: string;
let cleanupCli: () => void;
beforeAll(async () => {
  const prepared = await prepareCliEntry();
  cliEntry = prepared.entry;
  cleanupCli = prepared.cleanup;
});
afterAll(() => cleanupCli?.());

function run(args: string[], home: string) {
  // Only PATH and HOME: no tokens or other variables reach the probe.
  return execCli(cliEntry, args, {
    env: { PATH: process.env.PATH, HOME: home },
  });
}

describe.concurrent('handshake contract v1 conformance', () => {
  it('the vendored contract matches its pin', () => {
    const sha = createHash('sha256').update(raw).digest('hex');
    expect(sha).toBe(PINNED_SHA256);
    expect(readFileSync(`${contractPath}.sha256`, 'utf8').split(/\s+/)[0]).toBe(sha);
  });

  it('`lexicon --ashlr-handshake --json` conforms and every gated capability runs its contract argv', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'lexicon-conformance-'));
    try {
      const r = await run(['--ashlr-handshake', '--json'], home);
      expect(r.status).toBe(0);
      const h = JSON.parse(r.stdout.trim());
      expect(checkHandshake(h, contract)).toEqual([]);
      const gated = gatedFor(h, contract);
      expect(gated.map(([cap]) => cap)).toContain('doctor-fix');
      for (const [cap, g] of gated) {
        const out = await run(g.argv, home);
        expect(checkGatedRun(cap, g, out.status, out.stdout)).toEqual([]);
        if (g.read_only) expect(readdirSync(home)).toEqual([]);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  it('`lexicon doctor --json` carries the ashlr.doctor v1 wrapper, keeps its fields and exit code', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'lexicon-doctor-'));
    try {
      const r = await execCli(cliEntry, ['doctor', '--json'], {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH, HOME: home, LEXICON_PATH: path.join(home, 'none', 'lexicon.yaml') },
      });
      const d = JSON.parse(r.stdout);
      expect(checkDoctor(d, contract)).toEqual([]);
      expect(d).toMatchObject({ kind: 'ashlr.doctor', tool: 'lexicon' });
      for (const k of ['ok', 'ready', 'summary', 'nextStep', 'paths', 'versions']) expect(d).toHaveProperty(k);
      for (const c of d.checks) {
        expect(c.status).toBe(c.level);
        expect(c.summary).toBe(c.message);
      }
      const anyFail = d.checks.some((c: { level: string }) => c.level === 'fail');
      expect(d.status).toBe(anyFail ? 'fail' : d.checks.some((c: { level: string }) => c.level === 'warn') ? 'warn' : 'ok');
      expect(r.status).toBe(anyFail ? 1 : 0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});
