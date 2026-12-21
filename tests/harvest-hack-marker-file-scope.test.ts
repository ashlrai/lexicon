import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { harvestRepo } from '../src/core/harvest.js';
import { withScratchRepo } from './helpers/scratch-repo.js';

// The HACK contract is scoped to the text the harvester scans for
// identifiers: source extensions, plus README prose for external evidence.
// A marker-looking line in a file the scanner skips (.toml config, .json
// data) or in markdown that is not a README contributes neither the marker
// nor the name beside it, while the same line in source still yields the
// name and in README prose it is brand evidence that needs no `symbols`.
describe('HACK marker across file types', () => {
  it('only counts the marker-adjacent name in files the identifier scanner reads', async () => {
    await withScratchRepo(async (repo) => {
      await fs.writeFile(path.join(repo, 'note.ts'), '// HACK: revisit QuasarWidget\n');
      await fs.writeFile(path.join(repo, 'settings.toml'), '# HACK: revisit NebulaConfig\n');
      await fs.writeFile(path.join(repo, 'config.json'), '{"note": "HACK: revisit PulsarData"}\n');
      await fs.writeFile(path.join(repo, 'notes.md'), '// HACK: revisit VegaDocs\n');

      const candidates = await harvestRepo(repo, { git: false, minCount: 1, symbols: true });
      expect(candidates.map(({ canonical, category, source, count, evidence }) =>
        ({ canonical, category, source, count, evidence }))).toEqual([{
        canonical: 'QuasarWidget', category: 'identifier', source: 'harvest:repo',
        count: 1, evidence: ['note.ts'],
      }]);
    });
  });

  it('never proposes the marker from README prose while the adjacent name is brand evidence', async () => {
    await withScratchRepo(async (repo) => {
      const readme = path.join(repo, 'README.md');
      await fs.writeFile(readme, 'We track HACK QuasarWidget here.\n');

      const candidates = await harvestRepo(repo, { git: false, minCount: 1 });
      expect(candidates.map(({ canonical, category, source, count, evidence }) =>
        ({ canonical, category, source, count, evidence }))).toEqual([{
        canonical: 'QuasarWidget', category: 'brand', source: 'harvest:repo',
        count: 1, evidence: ['README.md'],
      }]);

      await fs.appendFile(readme, 'We track HACK QuasarWidget again.\n');
      expect(await harvestRepo(repo, { git: false })).toEqual([
        expect.objectContaining({
          canonical: 'QuasarWidget', category: 'brand', source: 'harvest:repo',
          count: 2, evidence: ['README.md'],
        }),
      ]);
    });
  });
});
