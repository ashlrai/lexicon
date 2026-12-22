import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { harvestReport, harvestRepo } from '../src/core/harvest.js';

const dirs: string[] = [];
async function repoWith(source: string): Promise<string> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-hack-'));
  dirs.push(base);
  // `repo` is a generic root name, so only what the test writes is proposed.
  const dir = path.join(base, 'repo');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'marker.ts'), source);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

// HACK is a recognized comment marker: harvest reads the comment for the
// names around it but never proposes the marker word itself.
describe('harvest HACK marker', () => {
  it('reports an isolated HACK marker at its one-based source line', async () => {
    const dir = await repoWith('const x = 1;\n\n// HACK\nconst y = 2;\n');

    expect(await harvestReport(dir, { git: false, symbols: true, markerLimit: 10 })).toEqual({
      candidates: [],
      filesScanned: 1,
      truncated: false,
      symbolsOnly: 0,
      belowMinCount: 0,
      markers: [{ marker: 'HACK', file: 'marker.ts', line: 3 }],
    });
  });

  it('keeps the relative source location of a name in a standalone HACK comment', async () => {
    const dir = await repoWith('// ordinary comment\n');
    await fs.mkdir(path.join(dir, 'src', 'nested'), { recursive: true });
    const relativeFile = path.join('src', 'nested', 'marker.ts');
    const file = path.join(dir, relativeFile);
    const lines = [
      'const retry = true;',
      '// HACK: retry NebulaRelay after disconnect',
      'const ready = false;',
    ];
    await fs.writeFile(file, lines.join('\n') + '\n');

    const options = { git: false, minCount: 1, symbols: true };
    const report = await harvestReport(dir, options);
    // HACK is a standalone marker, not a candidate. Evidence must point to
    // the nested source file, not the unrelated file with the same basename.
    expect(report.candidates).toEqual([
      {
        canonical: 'NebulaRelay', category: 'identifier', source: 'harvest:repo',
        count: 1, evidence: [relativeFile], suggestedAliases: [],
      },
    ]);
    expect(report.filesScanned).toBe(2);
    expect(report.truncated).toBe(false);

    // Evidence is file-level. Changing only the second line proves the
    // candidate came from the text following the marker on that line.
    lines[1] = '// HACK: retry after disconnect';
    await fs.writeFile(file, lines.join('\n') + '\n');
    expect(await harvestRepo(dir, options)).toEqual([]);
  });

  it('counts a name found only in HACK comment text as source evidence', async () => {
    const dir = await repoWith('// HACK: retry NebulaRelay after disconnect\n');
    const options = { git: false, minCount: 1 };

    expect(await harvestRepo(dir, options)).toEqual([]);
    expect(await harvestRepo(dir, { ...options, symbols: true })).toEqual([
      expect.objectContaining({
        canonical: 'NebulaRelay', category: 'identifier', source: 'harvest:repo',
        count: 1, evidence: ['marker.ts'],
      }),
    ]);

    await fs.writeFile(path.join(dir, 'README.md'), 'We use NebulaRelay today.\n');
    const corroborated = await harvestRepo(dir, options);
    expect(corroborated).toEqual([
      expect.objectContaining({ canonical: 'NebulaRelay', count: 2 }),
    ]);
    expect(corroborated[0]?.evidence).toEqual(expect.arrayContaining(['marker.ts', 'README.md']));
    expect(await harvestRepo(dir, { ...options, identifiers: false })).toEqual([
      expect.objectContaining({ canonical: 'NebulaRelay', count: 1, evidence: ['README.md'] }),
    ]);
  });

  it('harvests the name beside a HACK comment and not the marker', async () => {
    const dir = await repoWith('// HACK: retry in QuasarWidget\nclass QuasarWidget {}\n');
    const candidates = await harvestRepo(dir, { git: false, minCount: 1, symbols: true });
    // The comment mention and the declaration count once each: the marker
    // does not suppress the rest of its line, and no casing of it appears.
    expect(candidates).toEqual([
      expect.objectContaining({
        canonical: 'QuasarWidget', category: 'identifier', source: 'harvest:repo',
        count: 2, evidence: ['marker.ts'],
      }),
    ]);
    const names = candidates.map((c) => c.canonical);
    for (const spelling of ['HACK', 'Hack', 'hack']) {
      expect(names).not.toContain(spelling);
    }
  });

  it('does not propose HACK even when it is the only comment word', async () => {
    const dir = await repoWith('// HACK\nexport const x = 1;\n');
    // docs/harvest-markers.md: uppercase standalone markers do not match
    // the source scanner, even when source-only symbols are requested.
    for (const symbols of [false, true]) {
      expect(await harvestReport(dir, { git: false, minCount: 1, symbols })).toEqual({
        candidates: [], filesScanned: 1, truncated: false,
        symbolsOnly: 0, belowMinCount: 0,
      });
    }
  });

  it('counts HACK only from the manifest when it also appears as a source marker', async () => {
    const dir = await repoWith('// HACK: retry QuasarHACK after disconnect\n');
    await fs.writeFile(path.join(dir, 'Cargo.toml'), '[package]\nname = "HACK"\n');

    expect(await harvestRepo(dir, { git: false, minCount: 1, symbols: true })).toEqual([
      expect.objectContaining({
        canonical: 'HACK', category: 'product', source: 'harvest:package',
        count: 1, evidence: ['Cargo.toml#package.name'],
      }),
      expect.objectContaining({
        canonical: 'QuasarHACK', category: 'identifier', source: 'harvest:repo',
        count: 1, evidence: ['marker.ts'],
      }),
    ]);
  });

  it('ignores HACK in block comments and the doc prose scan', async () => {
    const dir = await repoWith('/* HACK: drain NebulaQueue */\nclass NebulaQueue {}\n');
    await fs.writeFile(path.join(dir, 'README.md'), 'HACK: tune NebulaQueue.\n');
    const candidates = await harvestRepo(dir, { git: false, minCount: 1, symbols: true });
    // README corroboration promotes the name to a brand; the marker itself is
    // all caps, so neither the source nor the prose scanner picks it up.
    expect(candidates).toEqual([
      expect.objectContaining({
        canonical: 'NebulaQueue', category: 'brand', source: 'harvest:repo', count: 3,
      }),
    ]);
    expect(candidates[0]?.evidence).toEqual(expect.arrayContaining(['marker.ts', 'README.md']));
  });
});

// A marker only counts as a standalone word. HACK inside a longer ordinary
// word (Hackathon, SHORTHACKS) is part of that word: harvest keeps the whole
// word when it qualifies and never reports the embedded marker.
describe('harvest HACK embedded in a longer word', () => {
  it('keeps the whole word and never proposes the embedded marker', async () => {
    const dir = await repoWith(
      '// SHORTHACKS and HackathonSync\nconst HackathonLedger = 1;\n// HackathonLedger HackathonSync HackathonSync\n',
    );
    await fs.writeFile(path.join(dir, 'README.md'), 'We run Hackathon and Hackathon events. HACKS: none.\n');
    const candidates = await harvestRepo(dir, { git: false, minCount: 1, symbols: true });
    const names = candidates.map((c) => c.canonical);
    expect(names).toContain('Hackathon');
    expect(names).toContain('HackathonSync');
    expect(names).toContain('HackathonLedger');
    for (const embedded of ['HACK', 'Hack', 'hack', 'HACKS', 'SHORTHACKS']) {
      expect(names).not.toContain(embedded);
    }
  });
});
