import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harvestReport, harvestRepo } from '../src/core/harvest.js';

// An empty temporary file has no text to scan, so harvesting it must yield no
// candidates (and so no TODO/FIXME/HACK/XXX/NOTE markers) and must not throw.
describe('harvest of an empty file', () => {
  let root: string;
  let tmp: string;

  beforeEach(async () => {
    // Scan a short subdirectory: the root directory's own name can be proposed.
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-harvest-empty-'));
    tmp = path.join(root, 'w');
    await fs.mkdir(tmp);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('returns no candidates from a lone empty file', async () => {
    await fs.writeFile(path.join(tmp, 'empty.ts'), '');
    await expect(harvestRepo(tmp, { git: false, minCount: 1, symbols: true })).resolves.toEqual([]);
  });

  it('reports no candidates, markers or throw through harvestReport', async () => {
    await fs.writeFile(path.join(tmp, 'empty.txt'), '');
    const report = await harvestReport(tmp, { git: false, minCount: 1, symbols: true, markerLimit: 50 });
    expect(report.candidates).toEqual([]);
    expect(report.markers).toEqual([]);
    expect(report.filesScanned).toBeLessThanOrEqual(1);
    const names = report.candidates.map((c) => c.canonical.toUpperCase());
    for (const marker of ['TODO', 'FIXME', 'HACK', 'XXX', 'NOTE']) {
      expect(names).not.toContain(marker);
    }
  });

  it('returns no candidates for a git-tracked empty file', async () => {
    const git = (...args: string[]): void => {
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: tmp, stdio: 'ignore' });
    };
    git('init', '-q');
    await fs.writeFile(path.join(tmp, 'empty.md'), '');
    git('add', '.');
    git('commit', '-q', '-m', 'empty');
    const report = await harvestReport(tmp, { minCount: 1, symbols: true, markerLimit: 50 });
    expect(report.markers).toEqual([]);
    const names = report.candidates.map((c) => c.canonical.toUpperCase());
    for (const marker of ['TODO', 'FIXME', 'HACK', 'XXX', 'NOTE']) expect(names).not.toContain(marker);
  });
});
