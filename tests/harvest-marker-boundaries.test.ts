import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { harvestRepo, harvestReport } from '../src/core/harvest.js';
import { withScratchRepo } from './helpers/scratch-repo.js';

describe('harvest marker boundaries', () => {
  it.each(['TODO', 'FIXME', 'NOTE', 'HACK', 'XXX'])(
    'counts names on the first %s comment line and preserves the source',
    async (marker) => {
      await withScratchRepo(async (repo) => {
        const file = path.join(repo, 'markers.ts');
        const source = `// ${marker}: retry QuasarWidget\r\nclass NebulaQueue {}\r\n`;
        await fs.writeFile(file, source);

        // QuasarWidget occurs only on line 1. Harvest reports its count and
        // relative file path; it does not return comment text or line numbers.
        expect(await harvestReport(repo, { git: false, symbols: true, minCount: 1 })).toEqual({
          candidates: [
            { canonical: 'NebulaQueue', category: 'identifier', source: 'harvest:repo', count: 1, evidence: ['markers.ts'], suggestedAliases: [] },
            { canonical: 'QuasarWidget', category: 'identifier', source: 'harvest:repo', count: 1, evidence: ['markers.ts'], suggestedAliases: [] },
          ],
          truncated: false,
          filesScanned: 1,
          belowMinCount: 0,
          symbolsOnly: 0,
        });
        expect(await fs.readFile(file, 'utf8')).toBe(source);
      });
    },
  );

  it.each([
    { ending: 'LF', newline: '\n' },
    { ending: 'CRLF', newline: '\r\n' },
  ])('scans the last marker line without a trailing newline ($ending)', async ({ newline }) => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-marker-last-line-'));
    try {
      const repo = path.join(tmp, 'repo');
      await fs.mkdir(repo);
      await fs.writeFile(path.join(repo, 'uppercase.ts'), ['const x = 1;', '', '// TODO: QuasarWidget'].join(newline));
      await fs.writeFile(path.join(repo, 'mixed.ts'), ['const x = 1;', '', '// FixMe'].join(newline));

      // Each candidate occurs exclusively on line 3. Harvest evidence records
      // the relative file path, and the count must include the final line.
      expect(await harvestRepo(repo, { git: false, symbols: true, minCount: 1 })).toEqual([
        { canonical: 'FixMe', category: 'identifier', source: 'harvest:repo', count: 1, evidence: ['mixed.ts'], suggestedAliases: [] },
        { canonical: 'QuasarWidget', category: 'identifier', source: 'harvest:repo', count: 1, evidence: ['uppercase.ts'], suggestedAliases: [] },
      ]);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it.each(['TODO', 'FIXME', 'NOTE', 'HACK', 'XXX'])(
    'excludes standalone %s at either input edge while scanning adjacent identifiers',
    async (marker) => {
      const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-marker-edge-'));
      try {
        // Each file has no leading or trailing whitespace or newline.
        await fs.writeFile(path.join(repo, 'start.ts'), `${marker}:QuasarWidget`);
        await fs.writeFile(path.join(repo, 'end.ts'), `NebulaWidget:${marker}`);
        await fs.writeFile(path.join(repo, 'alone.ts'), marker);

        const candidates = await harvestRepo(repo, { git: false, symbols: true, minCount: 1 });
        expect(candidates.map(({ canonical }) => canonical)).not.toContain(marker);
        expect(candidates.filter(({ category }) => category === 'identifier')
          .map(({ canonical, count, evidence }) => ({ canonical, count, evidence }))
          .sort((a, b) => a.canonical.localeCompare(b.canonical)))
          .toEqual([
            { canonical: 'NebulaWidget', count: 1, evidence: ['end.ts'] },
            { canonical: 'QuasarWidget', count: 1, evidence: ['start.ts'] },
          ]);
      } finally {
        await fs.rm(repo, { recursive: true, force: true });
      }
    },
  );

  it('recognizes mixed-case FixMe at both input edges under the case-sensitive contract', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-marker-case-edge-'));
    try {
      await fs.writeFile(path.join(repo, 'start.ts'), 'FixMe:QuasarWidget');
      await fs.writeFile(path.join(repo, 'end.ts'), 'NebulaWidget:FixMe');

      const candidates = await harvestRepo(repo, { git: false, symbols: true, minCount: 1 });
      expect(candidates.find(({ canonical }) => canonical === 'FixMe')).toMatchObject({
        category: 'identifier', source: 'harvest:repo', count: 2,
        evidence: expect.arrayContaining(['start.ts', 'end.ts']),
      });
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  it.each(['TODO', 'FIXME', 'NOTE', 'HACK', 'XXX'])(
    'keeps whole identifiers containing %s while ignoring standalone occurrences',
    async (marker) => {
      const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-marker-boundary-'));
      try {
        const suffix = `Quasar${marker}`;
        const middle = `Nebula${marker}Beacon`;
        await fs.writeFile(path.join(repo, 'markers.ts'), [
          `// ${marker}: (${marker}) [${marker}]`,
          `// ${suffix} ${middle}`,
          `const text = '${suffix} ${middle}';`,
          // ASCII word characters prevent a separate match at Quasar/Nebula.
          `x${suffix} _${suffix} 2${suffix}`,
          `x${middle} _${middle} 2${middle}`,
          // The scan has a boundary after punctuation and non-ASCII letters.
          `-${suffix} é${middle}`,
        ].join('\n'));

        const candidates = await harvestRepo(repo, { git: false, symbols: true, minCount: 1 });
        const identifiers = candidates.filter((candidate) => candidate.category === 'identifier');
        expect(identifiers.map(({ canonical, count, evidence }) => ({ canonical, count, evidence })))
          .toEqual(expect.arrayContaining([
            { canonical: suffix, count: 3, evidence: ['markers.ts'] },
            { canonical: middle, count: 3, evidence: ['markers.ts'] },
          ]));
        expect(identifiers.map(({ canonical }) => canonical).sort()).toEqual([middle, suffix].sort());
      } finally {
        await fs.rm(repo, { recursive: true, force: true });
      }
    },
  );

  it.each(['TODO', 'FIXME', 'NOTE', 'HACK', 'XXX'])(
    'counts %s embedded in README names without counting the standalone marker',
    async (marker) => {
      const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-marker-prose-'));
      try {
        const name = `Quasar${marker}Beacon`;
        await fs.writeFile(path.join(repo, 'README.md'), `We use ${marker}, ${name}, and ${name}.\n`);

        const candidates = await harvestRepo(repo, { git: false, minCount: 1 });
        const brands = candidates.filter((candidate) => candidate.category === 'brand');
        expect(brands.map(({ canonical, count, evidence }) => ({ canonical, count, evidence })))
          .toEqual([{ canonical: name, count: 2, evidence: ['README.md'] }]);
      } finally {
        await fs.rm(repo, { recursive: true, force: true });
      }
    },
  );
});
