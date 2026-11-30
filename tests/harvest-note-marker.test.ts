import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { harvestRepo } from '../src/core/harvest.js';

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

  it('ignores NOTE in block comments and the doc prose scan', async () => {
    const dir = await repoWith('/* NOTE: drain NebulaQueue */\nclass NebulaQueue {}\n');
    await fs.writeFile(path.join(dir, 'NOTES.md'), 'NOTE: tune NebulaQueue.\n');
    const candidates = await harvestRepo(dir, { git: false, minCount: 1, symbols: true });
    const names = candidates.map((c) => c.canonical);
    expect(names).toContain('NebulaQueue');
    expect(names).not.toContain('NOTE');
  });
});
