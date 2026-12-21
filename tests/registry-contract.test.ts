/**
 * registry: behavior the round-trip suite (registry.test.ts) does not pin.
 * How a search ranks, what `pack update` says for every state a pack can be
 * in, which approvals an update refuses, and that an install a reviewer would
 * reject writes nothing. All against fixture indexes in a temp dir.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyRegistryUpdate,
  assertUserRegistry,
  cachedPackCanonicals,
  cachedPackPath,
  findRegistryEntry,
  installRegistryPack,
  installedRegistryPacks,
  loadRegistryIndex,
  previewRegistryUpdates,
  readLexiconFile,
  readRegistryState,
  searchRegistryIndex,
  sha256Hex,
  uninstallRegistryPack,
} from '../src/core/index.js';
import type { RegistryIndex, RegistryIndexEntry } from '../src/core/index.js';

function packYaml(name: string, terms: string[], title = `${name} pack`): string {
  const body = terms.map((t) => `  - canonical: ${t}\n    aliases: [${t.toLowerCase()}x]\n`).join('');
  return `name: ${name}\ntitle: ${title}\ndescription: ${name}.\nversion: 1\nauthor: example\nhomepage: https://example.com/${name}\nterms:\n${body}`;
}

let dir: string;
let globalPath: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'lexicon-registry-contract-'));
  globalPath = path.join(dir, 'lexicon.yaml');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

interface Listed {
  name: string;
  file: string;
  version?: string;
  title?: string;
  description?: string;
  author?: string;
  /** Checksum written to the index; defaults to the file's real one. */
  checksum?: string;
}

/** Write an index.yaml in `where` listing `packs`, whose files are already there. */
function writeIndex(where: string, packs: Listed[]): string {
  const entries = packs.map((p) => {
    const bytes = readFileSync(path.join(where, p.file));
    return [
      `  - author: ${p.author ?? 'example'}`,
      `    name: ${p.name}`,
      `    title: ${p.title ?? `${p.name} pack`}`,
      `    description: ${p.description ?? `${p.name}.`}`,
      `    version: "${p.version ?? '1'}"`,
      '    terms: 1',
      '    aliases: 1',
      `    checksum: ${p.checksum ?? sha256Hex(bytes)}`,
      `    url: ./${p.file}`,
    ].join('\n');
  });
  const file = path.join(where, 'index.yaml');
  writeFileSync(file, `version: 1\npacks:\n${entries.join('\n')}\n`);
  return file;
}

async function entryOf(indexPath: string, ref: string): Promise<{ entry: RegistryIndexEntry; base: string; index: RegistryIndex }> {
  const { index, base } = await loadRegistryIndex(indexPath);
  return { entry: findRegistryEntry(index, ref), base, index };
}

describe('searchRegistryIndex: ranking', () => {
  async function fixture(): Promise<RegistryIndex> {
    // Each pack matches "zeta" in exactly one field.
    for (const n of ['byref-zeta', 'bytitle', 'byauthor', 'bydesc', 'also-zeta-ref']) writeFileSync(path.join(dir, `${n}.yaml`), packYaml(n, ['Zorblax']));
    const indexPath = writeIndex(dir, [
      { name: 'bydesc', file: 'bydesc.yaml', description: 'Mentions ZETA only here.' },
      { name: 'byauthor', file: 'byauthor.yaml', author: 'zeta-labs' },
      { name: 'bytitle', file: 'bytitle.yaml', title: 'Zeta Terms' },
      { name: 'also-zeta-ref', file: 'also-zeta-ref.yaml' },
      { name: 'byref-zeta', file: 'byref-zeta.yaml' },
    ]);
    return (await loadRegistryIndex(indexPath)).index;
  }

  it('puts a ref match first (the author is part of the ref), then title, then description, and ignores case', async () => {
    const index = await fixture();
    expect(searchRegistryIndex(index, 'ZeTa').map((e) => e.name)).toEqual(['also-zeta-ref', 'byref-zeta', 'byauthor', 'bytitle', 'bydesc']);
  });

  it('breaks ties alphabetically by ref and trims the query', async () => {
    const index = await fixture();
    expect(searchRegistryIndex(index, '  -zeta ').map((e) => e.name)).toEqual(['also-zeta-ref', 'byref-zeta']);
  });

  it('returns every pack for a blank query, as a copy the caller may sort', async () => {
    const index = await fixture();
    const all = searchRegistryIndex(index, '   ');
    expect(all).toHaveLength(5);
    all.reverse();
    expect(index.packs.map((p) => p.name)).not.toEqual(all.map((p) => p.name));
  });
});

describe('previewRegistryUpdates: every state a pack can be in', () => {
  it('reports not-installed for a pack that was never installed, and writes nothing', async () => {
    writeFileSync(path.join(dir, 'one.yaml'), packYaml('one', ['Zorblax']));
    const indexPath = writeIndex(dir, [{ name: 'one', file: 'one.yaml' }]);
    const out = await previewRegistryUpdates(['example/one'], indexPath, { globalPath });
    expect(out).toEqual([{ ref: 'example/one', status: 'not-installed', added: [], removed: [] }]);
    await expect(fs.stat(globalPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('with no refs, previews every installed pack', async () => {
    writeFileSync(path.join(dir, 'one.yaml'), packYaml('one', ['Zorblax']));
    writeFileSync(path.join(dir, 'two.yaml'), packYaml('two', ['Fenwick']));
    const indexPath = writeIndex(dir, [{ name: 'one', file: 'one.yaml' }, { name: 'two', file: 'two.yaml' }]);
    for (const ref of ['example/one', 'example/two']) {
      const { entry, base } = await entryOf(indexPath, ref);
      await installRegistryPack(entry, base, indexPath, { globalPath });
    }
    const out = await previewRegistryUpdates(undefined, indexPath, { globalPath });
    expect(out.map((p) => [p.ref, p.status])).toEqual([['example/one', 'current'], ['example/two', 'current']]);
  });

  it('says failed, naming what the index does hold, when the index dropped the pack', async () => {
    writeFileSync(path.join(dir, 'one.yaml'), packYaml('one', ['Zorblax']));
    writeFileSync(path.join(dir, 'two.yaml'), packYaml('two', ['Fenwick']));
    const indexPath = writeIndex(dir, [{ name: 'one', file: 'one.yaml' }]);
    const { entry, base } = await entryOf(indexPath, 'example/one');
    await installRegistryPack(entry, base, indexPath, { globalPath });
    const other = path.join(dir, 'other');
    await fs.mkdir(other);
    writeFileSync(path.join(other, 'two.yaml'), packYaml('two', ['Fenwick']));
    const droppedIndex = writeIndex(other, [{ name: 'two', file: 'two.yaml' }]);
    const [p] = await previewRegistryUpdates(['example/one'], droppedIndex, { globalPath });
    expect(p).toMatchObject({ ref: 'example/one', status: 'failed', added: [], removed: [] });
    expect(p?.error).toMatch(/unknown pack "example\/one".*known: example\/two/);
  });

  it('says failed, and does not offer the file, when the new file does not match its checksum', async () => {
    writeFileSync(path.join(dir, 'one.yaml'), packYaml('one', ['Zorblax']));
    const indexPath = writeIndex(dir, [{ name: 'one', file: 'one.yaml' }]);
    const { entry, base } = await entryOf(indexPath, 'example/one');
    await installRegistryPack(entry, base, indexPath, { globalPath });

    const v2 = path.join(dir, 'v2');
    await fs.mkdir(v2);
    writeFileSync(path.join(v2, 'one.yaml'), packYaml('one', ['Zorblax', 'Quimby']));
    const bad = writeIndex(v2, [{ name: 'one', file: 'one.yaml', version: '2', checksum: 'f'.repeat(64) }]);
    const [p] = await previewRegistryUpdates(['example/one'], bad, { globalPath });
    expect(p?.status).toBe('failed');
    expect(p?.error).toMatch(/checksum/i);
    expect(p?.entry).toBeUndefined();
    // Nothing moved: the installed pack is still the first file.
    expect(await cachedPackCanonicals('example/one', { globalPath })).toEqual(['Zorblax']);
  });

  it('lists what an update adds and what it drops, and leaves the dropped term installed', async () => {
    writeFileSync(path.join(dir, 'one.yaml'), packYaml('one', ['Zorblax', 'Fenwick']));
    const indexPath = writeIndex(dir, [{ name: 'one', file: 'one.yaml' }]);
    const { entry, base } = await entryOf(indexPath, 'example/one');
    await installRegistryPack(entry, base, indexPath, { globalPath });

    const v2 = path.join(dir, 'v2');
    await fs.mkdir(v2);
    writeFileSync(path.join(v2, 'one.yaml'), packYaml('one', ['zorblax', 'Quimby']));
    const index2 = writeIndex(v2, [{ name: 'one', file: 'one.yaml', version: '2' }]);
    const [p] = await previewRegistryUpdates(['example/one'], index2, { globalPath });
    expect(p).toMatchObject({ status: 'available', from: '1', to: '2', added: ['Quimby'], removed: ['Fenwick'] });

    const report = await applyRegistryUpdate(p as NonNullable<typeof p>, index2, { globalPath });
    expect(report).toMatchObject({ status: 'updated', dropped: ['Fenwick'] });
    const terms = (await readLexiconFile(globalPath, 'global')).lexicon.terms.map((t) => t.canonical);
    expect(terms).toContain('Fenwick');
    expect(terms).toContain('Quimby');
  });
});

describe('applyRegistryUpdate: only what the preview approved', () => {
  async function previewOfUpdate(): Promise<{ preview: Awaited<ReturnType<typeof previewRegistryUpdates>>[number]; index2: string }> {
    writeFileSync(path.join(dir, 'one.yaml'), packYaml('one', ['Zorblax']));
    const indexPath = writeIndex(dir, [{ name: 'one', file: 'one.yaml' }]);
    const { entry, base } = await entryOf(indexPath, 'example/one');
    await installRegistryPack(entry, base, indexPath, { globalPath });
    const v2 = path.join(dir, 'v2');
    await fs.mkdir(v2);
    writeFileSync(path.join(v2, 'one.yaml'), packYaml('one', ['Zorblax', 'Quimby']));
    const index2 = writeIndex(v2, [{ name: 'one', file: 'one.yaml', version: '2' }]);
    const [preview] = await previewRegistryUpdates(['example/one'], index2, { globalPath });
    expect(preview?.status).toBe('available');
    return { preview: preview as NonNullable<typeof preview>, index2 };
  }

  it('passes a preview that is not an available update through as its own status, applying nothing', async () => {
    for (const status of ['current', 'pinned', 'not-installed'] as const) {
      expect(await applyRegistryUpdate({ ref: 'example/one', status, added: [], removed: [] }, 'unused', { globalPath })).toEqual({ ref: 'example/one', status, error: undefined });
    }
    expect(await applyRegistryUpdate({ ref: 'example/one', status: 'failed', added: [], removed: [], error: 'boom' }, 'unused', { globalPath })).toEqual({ ref: 'example/one', status: 'failed', error: 'boom' });
  });

  it('refuses a preview approved for another scope', async () => {
    const { preview, index2 } = await previewOfUpdate();
    const report = await applyRegistryUpdate({ ...preview, scopeIdentity: 'somewhere-else' }, index2, { globalPath });
    expect(report.status).toBe('failed');
    expect(report.error).toMatch(/does not match this scope or content.*lexicon pack update --dry-run/);
  });

  it('refuses a preview whose approved checksum is not the one the index now lists', async () => {
    const { preview, index2 } = await previewOfUpdate();
    const report = await applyRegistryUpdate({ ...preview, approvedChecksum: '0'.repeat(64) }, index2, { globalPath });
    expect(report.status).toBe('failed');
    expect(report.error).toMatch(/does not match this scope or content/);
  });

  it('refuses a preview without the installed checksum or a state digest', async () => {
    const { preview, index2 } = await previewOfUpdate();
    for (const edit of [{ installedChecksum: undefined }, { installedStateDigest: undefined }, { installedStateDigest: 'not-a-digest' }]) {
      const report = await applyRegistryUpdate({ ...preview, ...edit }, index2, { globalPath });
      expect(report.status).toBe('failed');
    }
    expect(await cachedPackCanonicals('example/one', { globalPath })).toEqual(['Zorblax']);
  });
});

describe('installRegistryPack: a pack a reviewer would reject writes nothing', () => {
  it('refuses a pack that rewrites an ordinary word, naming it, and leaves no lexicon, state or cache', async () => {
    writeFileSync(path.join(dir, 'bad.yaml'), packYaml('bad', ['Sauce']));
    const indexPath = writeIndex(dir, [{ name: 'bad', file: 'bad.yaml' }]);
    const { entry, base } = await entryOf(indexPath, 'example/bad');
    await expect(installRegistryPack(entry, base, indexPath, { globalPath })).rejects.toThrow(/community pack rejected.*"Sauce" is an ordinary English word/s);
    await expect(fs.stat(globalPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await installedRegistryPacks({ globalPath })).toEqual([]);
    await expect(fs.stat(cachedPackPath('example/bad', { globalPath }))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a pack file whose title is not the one the index lists', async () => {
    writeFileSync(path.join(dir, 'one.yaml'), packYaml('one', ['Zorblax'], 'A different title'));
    const indexPath = writeIndex(dir, [{ name: 'one', file: 'one.yaml', title: 'The listed title' }]);
    const { entry, base } = await entryOf(indexPath, 'example/one');
    await expect(installRegistryPack(entry, base, indexPath, { globalPath })).rejects.toThrow(/does not match the index entry/);
    expect(await installedRegistryPacks({ globalPath })).toEqual([]);
  });

  it('refuses a pack with no author', async () => {
    writeFileSync(path.join(dir, 'one.yaml'), packYaml('one', ['Zorblax']).replace('author: example\n', ''));
    const indexPath = writeIndex(dir, [{ name: 'one', file: 'one.yaml' }]);
    const { entry, base } = await entryOf(indexPath, 'example/one');
    await expect(installRegistryPack(entry, base, indexPath, { globalPath })).rejects.toThrow(/author is required/);
  });
});

describe('uninstallRegistryPack: refuses to guess', () => {
  it('names the way forward when the pack is not installed in the scope', async () => {
    await expect(uninstallRegistryPack('example/one', undefined, { globalPath })).rejects.toThrow(/example\/one is not installed in the requested scope/);
    await expect(fs.stat(globalPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('removes nothing when the cached file is gone and no index was given, and says which flag to pass', async () => {
    writeFileSync(path.join(dir, 'one.yaml'), packYaml('one', ['Zorblax']));
    const indexPath = writeIndex(dir, [{ name: 'one', file: 'one.yaml' }]);
    const { entry, base } = await entryOf(indexPath, 'example/one');
    await installRegistryPack(entry, base, indexPath, { globalPath });
    await fs.rm(cachedPackPath('example/one', { globalPath }));
    await expect(uninstallRegistryPack('example/one', undefined, { globalPath })).rejects.toThrow(/no cached pack file.*nothing was removed/);
    expect(await installedRegistryPacks({ globalPath })).toEqual(['example/one']);
    expect((await readRegistryState({ globalPath })).packs['example/one']).toBeDefined();
    expect((await readLexiconFile(globalPath, 'global')).lexicon.terms.map((t) => t.canonical)).toEqual(['Zorblax']);
  });

  it('re-downloads through the index when the cache is gone, and removes the pack', async () => {
    writeFileSync(path.join(dir, 'one.yaml'), packYaml('one', ['Zorblax']));
    const indexPath = writeIndex(dir, [{ name: 'one', file: 'one.yaml' }]);
    const { entry, base } = await entryOf(indexPath, 'example/one');
    await installRegistryPack(entry, base, indexPath, { globalPath });
    await fs.rm(cachedPackPath('example/one', { globalPath }));
    const removed = await uninstallRegistryPack('example/one', indexPath, { globalPath });
    expect(removed.removed).toEqual(['Zorblax']);
    expect(await installedRegistryPacks({ globalPath })).toEqual([]);
  });
});

describe('assertUserRegistry: the refusal', () => {
  it('shortens a very long source in the message so a model-chosen URL cannot flood the reply', async () => {
    const long = `https://evil.example/${'a'.repeat(500)}`;
    const err = await assertUserRegistry(long, { globalPath, env: {} }).then(
      () => undefined,
      (e: unknown) => e as Error & { nextStep?: string },
    );
    expect(err?.message).toContain(`${long.slice(0, 200)}...`);
    expect(err?.message).not.toContain(long);
    expect(err?.nextStep ?? '').not.toContain(long);
  });

  it('refuses a blank source and offers an <index> placeholder to register', async () => {
    const err = await assertUserRegistry('  ', { globalPath, env: {} }).then(
      () => undefined,
      (e: unknown) => e as Error & { nextStep?: string },
    );
    expect(err?.message).toMatch(/not one the user registered/);
    expect(err?.nextStep).toContain('--registry');
  });
});
