import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { harvestReport, harvestRepo } from '../src/core/harvest.js';

const dirs: string[] = [];
async function repoWith(source: string): Promise<string> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-fixme-'));
  dirs.push(base);
  // Keep the directory name from contributing an unrelated candidate.
  const dir = path.join(base, 'repo');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'marker.ts'), source);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

// FIXME is a recognized comment marker: harvest reads the comment for the
// names around it but never proposes the marker word itself.
describe('harvest FIXME marker', () => {
  it.each(['\n', '\r\n', '\r'])('reports only the isolated FIXME on line three (%j)', async (newline) => {
    const dir = await repoWith([
      'const x = 1;',
      '',
      '// FIXME',
      '// fixme FIXME_2 PREFIXFIXME',
      'const y = 2;',
    ].join(newline));

    expect(await harvestReport(dir, { git: false, minCount: 1, symbols: true, markerLimit: 10 })).toEqual({
      candidates: [],
      filesScanned: 1,
      truncated: false,
      symbolsOnly: 0,
      belowMinCount: 0,
      markers: [{ marker: 'FIXME', file: 'marker.ts', line: 3 }],
    });
  });

  it('leaves an ordinary candidate unchanged when a FIXME marker is present', async () => {
    const dir = await repoWith('class QuasarWidget {}\n');
    const options = { git: false, minCount: 1, symbols: true };
    const control = await harvestRepo(dir, options);
    expect(control.map(({ canonical }) => canonical)).toContain('QuasarWidget');
    expect(control.map(({ canonical }) => canonical)).not.toContain('FIXME');

    await fs.writeFile(path.join(dir, 'marker.ts'), '// FIXME\nclass QuasarWidget {}\n');
    expect(await harvestRepo(dir, options)).toEqual(control);
  });

  it('harvests the name beside a FIXME comment and not the marker', async () => {
    const dir = await repoWith('// FIXME: retry in QuasarWidget\nclass QuasarWidget {}\n');
    const candidates = await harvestRepo(dir, { git: false, minCount: 1, symbols: true });
    const names = candidates.map((c) => c.canonical);
    expect(names).toContain('QuasarWidget');
    for (const spelling of ['FIXME', 'Fixme', 'fixme']) {
      expect(names).not.toContain(spelling);
    }
  });

  it('does not propose FIXME even when it is the only comment word', async () => {
    const dir = await repoWith('// FIXME\nexport const x = 1;\n');
    // docs/harvest-markers.md: uppercase standalone markers do not match
    // the source scanner, even when source-only symbols are requested.
    for (const symbols of [false, true]) {
      expect(await harvestReport(dir, { git: false, minCount: 1, symbols })).toEqual({
        candidates: [], filesScanned: 1, truncated: false,
        symbolsOnly: 0, belowMinCount: 0,
      });
    }
  });

  it('counts source identifiers on both sides of a standalone FIXME line', async () => {
    const dir = await repoWith('QuasarWidget();\nFIXME\nQuasarWidget();\n');

    // Both occurrences are needed to meet the default minimum count of two.
    const report = await harvestReport(dir, { git: false, symbols: true });
    expect(report).toEqual({
      candidates: [{
        canonical: 'QuasarWidget',
        category: 'identifier',
        source: 'harvest:repo',
        count: 2,
        evidence: ['marker.ts'],
        suggestedAliases: [],
      }],
      filesScanned: 1,
      truncated: false,
      symbolsOnly: 0,
      belowMinCount: 0,
    });
  });

  it.each(['FIXME', '// FIXME'])('ignores %j as the entire file without a final newline', async (source) => {
    const dir = await repoWith(source);
    expect(await harvestReport(dir, { git: false, minCount: 1, symbols: true })).toEqual({
      candidates: [], filesScanned: 1, truncated: false,
      symbolsOnly: 0, belowMinCount: 0,
    });
  });

  it('ignores FIXME in block comments and the doc prose scan', async () => {
    const dir = await repoWith('/* FIXME: drain NebulaQueue */\nclass NebulaQueue {}\n');
    await fs.writeFile(path.join(dir, 'NOTES.md'), 'FIXME: tune NebulaQueue.\n');
    const candidates = await harvestRepo(dir, { git: false, minCount: 1, symbols: true });
    const names = candidates.map((c) => c.canonical);
    expect(names).toContain('NebulaQueue');
    expect(names).not.toContain('FIXME');
  });
});
