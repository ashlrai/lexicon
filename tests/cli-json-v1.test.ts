import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildProgram } from '../src/cli/program.js';
import { jsonInvocation, jsonV1, versionedIO } from '../src/cli/json-output.js';
import { runDaemonCommand } from '../src/daemon/clipboard.js';
import { SUBPROCESS_CONCURRENCY, execCli, makeIO, prepareCliEntry } from './helpers.js';

vi.setConfig({ testTimeout: 30_000, maxConcurrency: SUBPROCESS_CONCURRENCY });

let home: string;
let env: NodeJS.ProcessEnv;
let cliEntry: string;
let cleanupCli: () => void;

beforeAll(async () => {
  home = mkdtempSync(path.join(os.tmpdir(), 'lexicon-json-v1-'));
  mkdirSync(path.join(home, '.git'));
  writeFileSync(path.join(home, 'lexicon.yaml'), 'version: 1\nterms:\n  - canonical: Ashlr.AI\n    aliases: [Ashler]\n');
  writeFileSync(path.join(home, 'terms.txt'), 'Kubernetes\n');
  env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.state'), LEXICON_PATH: path.join(home, 'lexicon.yaml'),
    CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    GEMINI_CLI_HOME: home, APPDATA: path.join(home, 'AppData'), PATH: '', NO_COLOR: '1' };
  const prepared = await prepareCliEntry();
  cliEntry = prepared.entry;
  cleanupCli = prepared.cleanup;
});
afterAll(() => {
  cleanupCli?.();
  rmSync(home, { recursive: true, force: true });
});

function run(args: string[]) {
  return execCli(cliEntry, ['--cwd', home, ...args], { env, timeout: 20_000 });
}

// Every existing command and nested action gets a real, isolated invocation.
// Writes use dry-run; protocols and interactive actions return useful refusals.
const cases: [string, string[], string][] = [
  ['init', ['--dry-run'], 'path'], ['add', ['Zed', 'zedd', '--dry-run'], 'term'],
  ['remove', ['Ashlr.AI', '--dry-run'], 'removed'], ['list', [], 'array'], ['terms', [], 'array'],
  ['terms add', ['Zed', '--heard', 'zedd', '--dry-run'], 'term'], ['normalize', ['Ashler'], 'output'],
  ['harvest', ['--limit', '1'], 'array'], ['export', [], 'formats'], ['path', [], 'global'],
  ['doctor', [], 'checks'], ['mcp', [], 'error'], ['hook', [], 'error'], ['daemon', [], 'error'],
  ['install-claude', [], 'client'], ['test-select', ['tests/cli-json-v1.test.ts'], 'commands'],
  ['import', ['terms.txt', 'text', '--dry-run'], 'counts'], ['install', ['cursor'], 'client'],
  ['uninstall', ['cursor', '--dry-run'], 'changes'], ['trust', ['--list'], 'trusted'],
  ['untrust', ['--dry-run'], 'error'], ['learn', ['Ashler', 'Ashlr.AI', '--dry-run'], 'heard'],
  ['stats', [], 'schemaVersion'], ['pending', [], 'pending'], ['pending list', [], 'pending'],
  ['pending accept', ['--all', '--dry-run'], 'accepted'], ['pending reject', ['--all', '--dry-run'], 'rejected'],
  ['serve', ['--status'], 'up'], ['voice', ['--status'], 'recording'],
  ['setup', ['--dry-run', '--clients', 'none', '--no-harvest', '--no-serve', '--no-packs'], 'plan'],
  ['suggest', [], 'array'], ['review', [], 'error'], ['edit', [], 'error'], ['pack', [], 'commands'],
  ['pack list', [], 'packs'], ['pack add', ['developer', '--dry-run'], '0.added'],
  ['pack remove', ['developer', '--dry-run'], 'removed'], ['pack show', ['developer'], 'name'],
  ['pack search', ['cardiology'], 'error'], ['pack update', ['--dry-run'], 'updates'],
  ['pack validate', ['registry/packs/cardiology.yaml'], 'errors'],
];

describe.concurrent('cli --json=v1 surface', () => {
  for (const [command, args, field] of cases) it(`${command} has a v1 shape`, async () => {
    const resolved = args.map((arg) => arg === 'terms.txt' ? path.join(home, arg) : arg.startsWith('registry/') ? path.resolve(arg) : arg);
    const result = await run([...command.split(' '), ...resolved, '--json=v1']);
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    const doc = JSON.parse(result.stdout);
    expect(Object.keys(doc)).toEqual(['schemaVersion', 'ok', 'data']);
    expect(doc).toMatchObject({ schemaVersion: 1, ok: result.status === 0 });
    if (field === 'array') expect(Array.isArray(doc.data)).toBe(true);
    else expect(doc.data).toHaveProperty(field);
  });

  it('keeps the coverage table complete as commands are added', () => {
    const names: string[] = [];
    const visit = (cmd: ReturnType<typeof buildProgram>, prefix = '') => {
      for (const sub of cmd.commands) {
        const name = `${prefix}${sub.name()}`;
        names.push(name);
        visit(sub, `${name} `);
      }
    };
    visit(buildProgram(makeIO()));
    expect(cases.map(([name]) => name).sort()).toEqual(names.sort());
  });

  it('preserves legacy JSON and human output', async () => {
    const [listJson, norm, legacy, versioned, plainPath] = await Promise.all([
      run(['list', '--json']),
      run(['normalize', 'Ashler']),
      run(['path', '--json']),
      run(['path', '--json=v1']),
      run(['path']),
    ]);
    expect(JSON.parse(listJson.stdout)).toEqual([{ canonical: 'Ashlr.AI', aliases: ['Ashler'], scope: 'global' }]);
    expect(norm.stdout).toBe('Ashlr.AI\n');
    expect(JSON.parse(versioned.stdout).data).toEqual(JSON.parse(legacy.stdout));
    expect(plainPath.stdout).not.toContain('schemaVersion');
  });

  it('versions parser errors, unknown versions, aliases, help and literal text', async () => {
    const parserCases = [['add'], ['list', '--limit', 'no'], ['unknown'], ['voice', '--seconds', 'no']];
    const [parserResults, v2, listLegacy, lsV1, statusV1, listHelp, versionV1, dashV, batch, literal] = await Promise.all([
      Promise.all(parserCases.map((args) => run([...args, '--json=v1']))),
      run(['add', 'NeverWritten', '--json=v2']),
      run(['list', '--json']),
      run(['ls', '--json=v1']),
      run(['status', '--json=v1']),
      run(['list', '--help', '--json=v1']),
      run(['--version', '--json=v1']),
      run(['normalize', '--json=v1', '--', '-v']),
      run(['pack', 'add', 'developer', 'missing-pack', '--dry-run', '--json=v1']),
      run(['normalize', '--', '--json=v1']),
    ]);
    for (const r of parserResults) {
      expect(JSON.parse(r.stdout)).toMatchObject({ schemaVersion: 1, ok: false, data: { error: expect.any(String), nextStep: expect.any(String) } });
    }
    expect(JSON.parse(v2.stdout).data.nextStep).toBe('use --json=v1');
    expect(JSON.parse(listLegacy.stdout)).toHaveLength(1);
    expect(JSON.parse(lsV1.stdout).data).toHaveLength(1);
    expect(JSON.parse(statusV1.stdout).data.checks).toBeInstanceOf(Array);
    expect(JSON.parse(listHelp.stdout).data.output).toContain('Usage:');
    expect(JSON.parse(versionV1.stdout).data.output).toMatch(/^\d+\.\d+\.\d+\n$/);
    expect(JSON.parse(dashV.stdout).data.output).toBe('-v');
    expect(batch.status).toBe(1);
    expect(JSON.parse(batch.stdout)).toMatchObject({ schemaVersion: 1, ok: false, data: [{ ok: true }, { ok: false }] });
    expect(literal.stdout).toBe('--json=v1\n');
    expect(jsonInvocation(['normalize', '--json=v1', '--', '-v']).args).toEqual(['normalize', '--json', '--', '-v']);
    expect(jsonV1([{ ok: true }, { ok: false, error: 'failed' }]).ok).toBe(false);
  });

  it('reports clipboard detection and one-shot results without human text', async () => {
    for (const which of [true, false]) {
      const io = makeIO();
      const code = await runDaemonCommand({ json: true, which, once: !which, quiet: true,
        read: async () => '', write: async () => {}, out: versionedIO(io).stdout, err: io.stderr });
      expect(code).toBe(0);
      expect(JSON.parse(io.out)).toMatchObject({ schemaVersion: 1, ok: true,
        data: which ? { backend: 'injected' } : { changed: false, written: false, corrections: 0, pasted: false } });
    }
  });
});
