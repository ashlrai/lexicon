import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { harvestRepo, harvestReport } from '../src/core/harvest.js';

const dirs: string[] = [];
async function repoWith(source: string): Promise<string> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-todo-'));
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

// TODO is a recognized comment marker: harvest reads the comment for the
// names around it but never proposes the marker word itself.
describe('harvest TODO marker', () => {
  it('harvests the name beside a TODO comment and not the marker', async () => {
    const dir = await repoWith('// TODO: retry in QuasarWidget\nclass QuasarWidget {}\n');
    const candidates = await harvestRepo(dir, { git: false, minCount: 1, symbols: true });
    const names = candidates.map((c) => c.canonical);
    expect(names).toContain('QuasarWidget');
    for (const spelling of ['TODO', 'Todo', 'todo', 'ToDo']) {
      expect(names).not.toContain(spelling);
    }
  });

  it('does not propose TODO even when it is the only comment word', async () => {
    const dir = await repoWith('// TODO\nexport const x = 1;\n');
    const candidates = await harvestRepo(dir, { git: false, minCount: 1, symbols: true });
    expect(candidates.map((c) => c.canonical)).not.toContain('TODO');
  });

  it('excludes repeated TODO markers before applying the candidate limit', async () => {
    const dir = await repoWith('// TODO: repair WidgetRelay\n// TODO: check again\n');
    const options = { git: false, minCount: 1, symbols: true };
    const candidates = await harvestRepo(dir, options);

    expect(candidates.map(({ canonical }) => canonical)).toEqual(['WidgetRelay']);
    expect(await harvestRepo(dir, { ...options, limit: 1 })).toEqual(candidates);
  });

  it('scans a file containing only a standalone TODO comment without finding a name', async () => {
    const dir = await repoWith('// TODO');
    const report = await harvestReport(dir, { git: false, minCount: 1, symbols: true });

    expect(report).toMatchObject({
      filesScanned: 1,
      candidates: [],
      belowMinCount: 0,
      symbolsOnly: 0,
    });
  });

  it('harvests a literal TODO project name with only its manifest evidence', async () => {
    const dir = await repoWith('// TODO\n');
    await fs.writeFile(path.join(dir, 'Cargo.toml'), '[package]\nname = "TODO"\n');

    const report = await harvestReport(dir, { git: false, minCount: 1, symbols: true });

    expect(report).toMatchObject({
      filesScanned: 2,
      candidates: [{
        canonical: 'TODO',
        category: 'product',
        source: 'harvest:package',
        evidence: ['Cargo.toml#package.name'],
        count: 1,
      }],
      belowMinCount: 0,
      symbolsOnly: 0,
    });
  });

  it('harvests names on both sides of lowercase todo in a source string', async () => {
    const dir = await repoWith('const message = "QuasarWidget todo: NebulaQueue";\nclass QuasarWidget {}\n');
    const candidates = await harvestRepo(dir, { git: false, minCount: 1, symbols: true });

    // Lowercase todo fails the PascalCase pattern. The scanner still reads the whole string.
    expect(candidates.map(({ canonical }) => canonical.toLowerCase())).not.toContain('todo');
    const identifiers = candidates.filter(({ category }) => category === 'identifier');
    expect(Object.fromEntries(identifiers.map(({ canonical, count }) => [canonical, count]))).toEqual({
      QuasarWidget: 2,
      NebulaQueue: 1,
    });
  });

  it('ignores TODO in block comments and the doc prose scan', async () => {
    const dir = await repoWith('/* TODO: drain NebulaQueue */\nclass NebulaQueue {}\n');
    await fs.writeFile(path.join(dir, 'README.md'), 'TODO: tune NebulaQueue.\n');
    const candidates = await harvestRepo(dir, { git: false, minCount: 1, symbols: true });
    const names = candidates.map((c) => c.canonical);
    expect(names).toContain('NebulaQueue');
    expect(names).not.toContain('TODO');
  });
});

// A marker only counts as a standalone word. TODO inside a longer ordinary
// word (Mastodon, TODOS, Todoist) is part of that word: harvest keeps the
// whole word when it qualifies and never reports the embedded marker.
describe('harvest TODO embedded in a longer word', () => {
  it('keeps the whole word and never proposes the embedded marker', async () => {
    const dir = await repoWith(
      '// MASTODONTODOS and TodoistSync\nconst MastodonTodoist = 1;\n// MastodonTodoist TodoistSync TodoistSync\n',
    );
    await fs.writeFile(path.join(dir, 'README.md'), 'We use Mastodon and Mastodon daily. TODOS: none.\n');
    const candidates = await harvestRepo(dir, { git: false, minCount: 1, symbols: true });
    const names = candidates.map((c) => c.canonical);
    expect(names).toContain('Mastodon');
    expect(names).toContain('TodoistSync');
    for (const embedded of ['TODO', 'Todo', 'todo', 'ToDo', 'TODOS']) {
      expect(names).not.toContain(embedded);
    }
  });
});
