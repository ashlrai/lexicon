/**
 * Removing a community pack when its cached copy is gone: the terms the pack
 * added cannot be known from state alone, so the removal either re-fetches the
 * pack from the index it came from (checksum re-verified) or refuses and says
 * how to supply one. Nothing is removed on a guess.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  cachedPackPath,
  findRegistryEntry,
  installRegistryPack,
  installedRegistryPacks,
  loadRegistryIndex,
  sha256Hex,
  uninstallRegistryPack,
} from '../src/core/index.js';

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
  - canonical: Echocardiogram
    aliases: [echocardiogram]
    category: product
`;

let dir: string;
let globalPath: string;
let indexPath: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'lexicon-registry-uncached-'));
  globalPath = path.join(dir, 'lexicon.yaml');
  writeFileSync(path.join(dir, 'cardiology.yaml'), PACK);
  indexPath = path.join(dir, 'index.yaml');
  writeFileSync(
    indexPath,
    [
      'version: 1',
      'packs:',
      '  - author: example',
      '    name: cardiology',
      '    title: Cardiology terms',
      '    description: Heart words.',
      '    version: "1"',
      '    terms: 2',
      '    aliases: 3',
      `    checksum: ${sha256Hex(Buffer.from(PACK))}`,
      '    url: ./cardiology.yaml',
      '',
    ].join('\n'),
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function install(): Promise<string> {
  const { index, base } = await loadRegistryIndex(indexPath);
  const entry = findRegistryEntry(index, 'example/cardiology');
  await installRegistryPack(entry, base, indexPath, { globalPath });
  return entry.ref;
}

describe('uninstallRegistryPack without a cached pack file', () => {
  it('refuses a pack that is not installed and changes nothing', async () => {
    await expect(uninstallRegistryPack('example/cardiology', indexPath, { globalPath })).rejects.toThrow(
      /not installed in the requested scope/,
    );
  });

  it('refuses without an index, leaving the terms and the pin in place', async () => {
    const ref = await install();
    rmSync(cachedPackPath(ref, { globalPath }));
    const before = readFileSync(globalPath, 'utf8');
    await expect(uninstallRegistryPack(ref, undefined, { globalPath })).rejects.toThrow(
      /no cached pack file for example\/cardiology.*nothing was removed/s,
    );
    expect(readFileSync(globalPath, 'utf8')).toBe(before);
    expect(await installedRegistryPacks({ globalPath })).toEqual([ref]);
  });

  it('re-fetches from the index it was installed from and removes exactly the pack terms', async () => {
    const ref = await install();
    rmSync(cachedPackPath(ref, { globalPath }));
    const result = await uninstallRegistryPack(ref, indexPath, { globalPath });
    expect([...result.removed].sort()).toEqual(['Echocardiogram', 'Metoprolol']);
    expect(await installedRegistryPacks({ globalPath })).toEqual([]);
    expect(readFileSync(globalPath, 'utf8')).not.toContain('Metoprolol');
  });

  it('will not trust a re-fetched pack whose bytes no longer match the pinned checksum', async () => {
    const ref = await install();
    rmSync(cachedPackPath(ref, { globalPath }));
    // The pack at the index's url changed after install; the index still
    // advertises the old checksum for it, so the swap must be caught.
    writeFileSync(path.join(dir, 'cardiology.yaml'), PACK.replace('Metoprolol', 'Atenolol'));
    await expect(uninstallRegistryPack(ref, indexPath, { globalPath })).rejects.toThrow();
    expect(readFileSync(globalPath, 'utf8')).toContain('Metoprolol');
    expect(await installedRegistryPacks({ globalPath })).toEqual([ref]);
  });
});
