/**
 * `lexicon pack show|search|update|validate` as a user types them: the real
 * commander program and the real pack handlers, against a fixture registry in
 * a temp dir. program.test.ts mocks the handlers; this pins that the flags a
 * user passes reach them and that a failing run sets a nonzero exit code.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildProgram } from '../src/cli/program.js';
import { sha256Hex } from '../src/core/index.js';
import { makeIO } from './helpers.js';

const PACK = `name: cardiology
title: Cardiology terms
description: Heart words.
version: 1
author: example
homepage: https://example.com/cardiology
terms:
  - canonical: Metoprolol
    aliases: [metoprolol, metropolol]
    category: brand
`;

let dir: string;
let indexPath: string;
const savedEnv = { LEXICON_PATH: process.env.LEXICON_PATH, LEXICON_TRUST_ALL: process.env.LEXICON_TRUST_ALL };

function writeIndex(packText: string): void {
  writeFileSync(path.join(dir, 'cardiology.yaml'), packText);
  writeFileSync(
    indexPath,
    `version: 1
packs:
  - author: example
    name: cardiology
    title: Cardiology terms
    description: Heart words.
    homepage: https://example.com/cardiology
    version: "1"
    terms: 1
    aliases: 2
    checksum: ${sha256Hex(Buffer.from(packText))}
    url: ./cardiology.yaml
`,
  );
}

async function lexicon(...args: string[]): Promise<{ out: string; err: string; code: number }> {
  const io = makeIO();
  process.exitCode = undefined;
  await buildProgram(io).parseAsync(['node', 'lexicon', '--cwd', dir, ...args]);
  const code = Number(process.exitCode ?? 0);
  process.exitCode = undefined;
  return { out: io.out, err: io.err, code };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'lexicon-pack-wiring-'));
  indexPath = path.join(dir, 'index.yaml');
  writeIndex(PACK);
  process.env.LEXICON_PATH = path.join(dir, 'lexicon.yaml');
  delete process.env.LEXICON_TRUST_ALL;
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  process.exitCode = undefined;
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('lexicon pack show', () => {
  it('prints a built-in pack and a community pack through --registry', async () => {
    const builtin = await lexicon('pack', 'show', 'developer');
    expect(builtin.code).toBe(0);
    expect(builtin.out).toContain('developer:');

    const community = await lexicon('pack', 'show', 'example/cardiology', '--registry', indexPath, '--json');
    expect(community.code).toBe(0);
    expect(JSON.parse(community.out)).toMatchObject({ ok: true, ref: 'example/cardiology', author: 'example' });
  });

  it('exits nonzero and names the missing flag for a community ref without --registry', async () => {
    const r = await lexicon('pack', 'show', 'example/cardiology');
    expect(r.code).toBe(1);
    expect(r.err).toContain('--registry');
  });
});

describe('lexicon pack search', () => {
  it('finds a community pack by a word in its description', async () => {
    const r = await lexicon('pack', 'search', 'heart', '--registry', indexPath, '--json');
    expect(r.code).toBe(0);
    expect(r.out).toContain('example/cardiology');
  });

  it('refuses to search without a registry', async () => {
    const r = await lexicon('pack', 'search', 'heart');
    expect(r.code).toBe(1);
    expect(r.err).toContain('pack search needs --registry');
  });
});

describe('lexicon pack update', () => {
  it('previews an update with --dry-run and leaves the installed pack alone', async () => {
    expect((await lexicon('pack', 'add', 'example/cardiology', '--registry', indexPath, '--yes')).code).toBe(0);
    writeIndex(`${PACK}  - canonical: Echocardiogram\n    aliases: [echo cardiogram]\n    category: product\n`);
    const r = await lexicon('pack', 'update', '--registry', indexPath, '--dry-run', '--json');
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, dryRun: true, updates: [expect.objectContaining({ status: 'updated', added: 1 })] });
    const shown = await lexicon('list', '--json');
    expect(shown.out).not.toContain('Echocardiogram');
  });
});

describe('lexicon pack validate', () => {
  it('passes a good pack file and fails a pack with no terms', async () => {
    const good = path.join(dir, 'good.yaml');
    writeFileSync(good, PACK);
    const ok = await lexicon('pack', 'validate', good);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('valid');

    const bad = path.join(dir, 'bad.yaml');
    writeFileSync(bad, 'name: empty\ntitle: Empty\nversion: 1\nterms: []\n');
    const failed = await lexicon('pack', 'validate', bad);
    expect(failed.code).toBe(1);
  });

  it('--strict turns a warning into a failure', async () => {
    const file = path.join(dir, 'warn.yaml');
    writeFileSync(file, PACK.replace('homepage: https://example.com/cardiology\n', ''));
    expect((await lexicon('pack', 'validate', file)).code).toBe(0);
    expect((await lexicon('pack', 'validate', file, '--strict')).code).toBe(1);
  });

  it('reports a missing file with a nonzero exit', async () => {
    const r = await lexicon('pack', 'validate', path.join(dir, 'nope.yaml'));
    expect(r.code).toBe(1);
    expect(r.err).toContain('file not found');
  });
});
