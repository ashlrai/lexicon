import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { harvestReport, harvestRepo } from '../src/core/harvest.js';

// TODO marker contract, per docs/harvest-markers.md: the marker is one exact
// uppercase literal in the generic identifier set, and a comment that carries
// it is scanned like any other text. These tests pin the edges of that
// contract the dedicated TODO suites do not already cover: a name before the
// marker inside one comment, a dot-TLD brand written inside the comment, the
// git-author path the generic set does not ban, and the belowMinCount report
// field at the default threshold.

async function withRepo(run: (repo: string) => Promise<void>): Promise<void> {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-todo-around-')));
  // `repo` is a generic root name, so only what the test writes is proposed.
  const repo = path.join(base, 'repo');
  await fs.mkdir(repo);
  try {
    await run(repo);
  } finally {
    await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

describe('TODO marker with surrounding text', () => {
  it('drops the marker but keeps the names before and after it in one comment', async () => {
    await withRepo(async (repo) => {
      await fs.writeFile(path.join(repo, 'note.ts'), '/* OrbitRelay TODO: see QuartzLoader */\n');
      const candidates = await harvestRepo(repo, { git: false, minCount: 1, symbols: true });
      expect(candidates.map(({ canonical, category, source, count, evidence }) =>
        ({ canonical, category, source, count, evidence }))).toEqual([
        { canonical: 'OrbitRelay', category: 'identifier', source: 'harvest:repo', count: 1, evidence: ['note.ts'] },
        { canonical: 'QuartzLoader', category: 'identifier', source: 'harvest:repo', count: 1, evidence: ['note.ts'] },
      ]);
    });
  });

  it('still proposes a dot-TLD brand written inside a TODO comment', async () => {
    await withRepo(async (repo) => {
      await fs.writeFile(path.join(repo, 'note.ts'), '// TODO: move this to Quasar.AI\n');
      await fs.writeFile(path.join(repo, 'note.py'), '# TODO: move this to Quasar.AI\n');

      // The brand scan does not consult comments, markers, `symbols` or
      // `minCount`: a brand inside a marker comment is a candidate under the
      // default options, and the bare marker still is not.
      const candidates = await harvestRepo(repo, { git: false });
      expect(candidates).toHaveLength(1);
      expect(candidates[0]).toMatchObject({
        canonical: 'Quasar.AI', category: 'brand', source: 'harvest:repo',
        count: 2, evidence: ['note.py', 'note.ts'],
      });
    });
  });

  it('proposes a commit author literally named TODO without counting the comment marker', async () => {
    await withRepo(async (repo) => {
      await fs.writeFile(path.join(repo, 'note.ts'), '// TODO: revisit QuasarWidget\n');
      try {
        execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
        execFileSync('git', ['add', 'note.ts'], { cwd: repo, stdio: 'ignore' });
        execFileSync('git', [
          '-c', 'user.name=TODO', '-c', 'user.email=todo@example.com', '-c', 'commit.gpgsign=false',
          'commit', '-q', '-m', 'marker author',
        ], { cwd: repo, stdio: 'ignore' });
      } catch {
        return; // no git here, so the marker-as-author path cannot be exercised
      }

      // The generic identifier set gates the source and prose scanners only;
      // git authors keep their own path. Count and evidence stay exact: if
      // the source scanner ever treated the comment marker as a candidate,
      // it would merge into this bucket instead of producing a separate one.
      const candidates = await harvestRepo(repo, { minCount: 1, symbols: true });
      expect(candidates.find(({ canonical }) => canonical === 'TODO')).toMatchObject({
        category: 'person', source: 'harvest:git', count: 1, evidence: ['git log'],
      });
      expect(candidates.find(({ canonical }) => canonical === 'QuasarWidget')).toMatchObject({
        category: 'identifier', source: 'harvest:repo', count: 1, evidence: ['note.ts'],
      });
    });
  });

  it('reports a once-seen TODO-adjacent name under belowMinCount at the default threshold', async () => {
    await withRepo(async (repo) => {
      await fs.writeFile(path.join(repo, 'note.ts'), '// TODO: revisit QuasarWidget\n');

      const held = await harvestReport(repo, { git: false });
      expect(held.candidates).toEqual([]);
      expect(held.symbolsOnly).toBe(1);
      expect(held.belowMinCount).toBe(0);

      const visible = await harvestReport(repo, { git: false, symbols: true });
      expect(visible.candidates).toEqual([]);
      expect(visible.symbolsOnly).toBe(0);
      expect(visible.belowMinCount).toBe(1);

      await fs.writeFile(path.join(repo, 'other.ts'), '// TODO: revisit QuasarWidget\n');
      const met = await harvestReport(repo, { git: false, symbols: true });
      expect(met.belowMinCount).toBe(0);
      expect(met.candidates).toHaveLength(1);
      expect(met.candidates[0]).toMatchObject({
        canonical: 'QuasarWidget', category: 'identifier', source: 'harvest:repo',
        count: 2, evidence: ['note.ts', 'other.ts'],
      });
    });
  });
});
