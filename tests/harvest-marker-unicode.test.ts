import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { harvestReport } from '../src/core/harvest.js';
import { withScratchRepo } from './helpers/scratch-repo.js';

describe('harvest marker locations in UTF-8 source', () => {
  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
    ['CR', '\r'],
  ])('preserves Unicode text and reports one-based marker lines (%s)', async (_ending, newline) => {
    await withScratchRepo(async (repo) => {
      const filename = '東京.ts';
      const file = path.join(repo, filename);
      const source = [
        '// résumé 🧪',
        '',
        '// café TODO: QuasarWidget 東京',
        '// 🧪 FIXME: QuasarWidget naïve',
        '// NOTE: QuasarWidget e\u0301',
        '',
        '// Ελληνικά HACK: QuasarWidget',
        '// 日本語 XXX: QuasarWidget 🚀',
      ].join(newline);
      await fs.writeFile(file, source, 'utf8');

      const report = await harvestReport(repo, { git: false, symbols: true, minCount: 1, markerLimit: 10 });
      expect(report.markers).toEqual([
        { marker: 'TODO', file: filename, line: 3 },
        { marker: 'FIXME', file: filename, line: 4 },
        { marker: 'NOTE', file: filename, line: 5 },
        { marker: 'HACK', file: filename, line: 7 },
        { marker: 'XXX', file: filename, line: 8 },
      ]);
      expect(report.candidates).toEqual([
        {
          canonical: 'QuasarWidget', category: 'identifier', source: 'harvest:repo',
          count: 5, evidence: [filename], suggestedAliases: [],
        },
      ]);
      expect(await fs.readFile(file)).toEqual(Buffer.from(source, 'utf8'));
    });
  });
});
