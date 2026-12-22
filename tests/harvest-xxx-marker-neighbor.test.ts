import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { harvestReport, harvestRepo } from '../src/core/harvest.js';
import { scratchRepoWith as repoWith } from './helpers/scratch-repo.js';

// The task contract in one place: the XXX marker is filtered out and the
// ordinary term next to it survives, in both the symbol and the prose path.
describe('harvest XXX marker beside an ordinary term', () => {
  it.each(['XXX', '// XXX'])('ignores standalone %j without a final newline', async (source) => {
    const dir = await repoWith({ 'a.ts': source, 'README.md': 'XXX' });
    for (const symbols of [false, true]) {
      expect(await harvestReport(dir, { git: false, minCount: 1, symbols })).toEqual({
        candidates: [],
        belowMinCount: 0,
        symbolsOnly: 0,
        filesScanned: 2,
        truncated: false,
      });
    }
  });

  it('drops XXX and keeps the neighboring term (symbols)', async () => {
    const dir = await repoWith({ 'a.ts': '// XXX QuasarWidget\nclass QuasarWidget {}\n' });
    const names = (await harvestRepo(dir, { git: false, minCount: 1, symbols: true })).map((c) => c.canonical);
    expect(names).toContain('QuasarWidget');
    expect(names).not.toContain('XXX');
  });

  it('drops XXX and keeps the neighboring term (README prose, default options)', async () => {
    const dir = await repoWith({
      'a.ts': 'export const x = 1;\n',
      'README.md': 'XXX NebulaQueue handles retries. XXX NebulaQueue drains.\n',
    });
    const names = (await harvestRepo(dir, { git: false, minCount: 1 })).map((c) => c.canonical);
    expect(names).toContain('NebulaQueue');
    expect(names).not.toContain('XXX');
  });
});
