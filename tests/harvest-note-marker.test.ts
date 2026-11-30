import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { harvestRepo, harvestReport } from '../src/core/harvest.js';

const dirs: string[] = [];
async function repoWith(source: string): Promise<string> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-note-'));
  dirs.push(base);
  // The generic root name keeps directory-name candidates out of the fixture.
  const dir = path.join(base, 'repo');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'marker.ts'), source);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

// NOTE is a recognized comment marker: harvest reads the comment for the
// names around it but never proposes the marker word itself.
describe('harvest NOTE marker', () => {
  it('harvests the name beside a NOTE comment and not the marker', async () => {
    const dir = await repoWith('// NOTE: retry in QuasarWidget\nclass QuasarWidget {}\n');
    const candidates = await harvestRepo(dir, { git: false, minCount: 1, symbols: true });
    const names = candidates.map((c) => c.canonical);
    expect(names).toContain('QuasarWidget');
    for (const spelling of ['NOTE', 'Note', 'note', 'Notes']) {
      expect(names).not.toContain(spelling);
    }
  });

  it('excludes a standalone NOTE comment and harvests the declaration below it', async () => {
    const dir = await repoWith('// NOTE\nexport class QuasarWidget {}\n');
    const candidates = await harvestRepo(dir, { git: false, minCount: 1, symbols: true });
    expect(candidates.map((c) => c.canonical)).toEqual(['QuasarWidget']);
  });

  it('scans a file containing only a standalone NOTE comment without finding a name', async () => {
    const dir = await repoWith('// NOTE');
    const report = await harvestReport(dir, { git: false, minCount: 1, symbols: true });

    expect(report).toMatchObject({
      filesScanned: 1,
      candidates: [],
      belowMinCount: 0,
      symbolsOnly: 0,
    });
  });

  it('keeps the neighboring term in the top result even when NOTE appears more often', async () => {
    const dir = await repoWith('// NOTE: retry in QuasarWidget\n// NOTE: revisit later\n');
    const candidates = await harvestRepo(dir, { git: false, minCount: 1, symbols: true, limit: 1 });

    expect(candidates).toEqual([
      expect.objectContaining({ canonical: 'QuasarWidget', count: 1, evidence: ['marker.ts'] }),
    ]);
  });

  it('counts identifiers on both sides of a standalone NOTE line in a block comment', async () => {
    const dir = await repoWith([
      '/*',
      'Check OrbitRelay and QuartzLoader.',
      'NOTE',
      'Retry OrbitRelay.',
      '*/',
    ].join('\n'));
    const candidates = await harvestRepo(dir, { git: false, minCount: 1, symbols: true });
    expect(candidates).toEqual([
      expect.objectContaining({ canonical: 'OrbitRelay', category: 'identifier', count: 2, evidence: ['marker.ts'] }),
      expect.objectContaining({ canonical: 'QuartzLoader', category: 'identifier', count: 1, evidence: ['marker.ts'] }),
    ]);
  });

  it('ignores NOTE in block comments and the doc prose scan', async () => {
    const dir = await repoWith('/* NOTE: drain NebulaQueue */\nclass NebulaQueue {}\n');
    await fs.writeFile(path.join(dir, 'NOTES.md'), 'NOTE: tune NebulaQueue.\n');
    const candidates = await harvestRepo(dir, { git: false, minCount: 1, symbols: true });
    const names = candidates.map((c) => c.canonical);
    expect(names).toContain('NebulaQueue');
    expect(names).not.toContain('NOTE');
  });
});
