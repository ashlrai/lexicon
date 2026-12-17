import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalPath, canonicalPathDeep, canonicalPathSync } from '../src/util/repo-path.js';

describe('canonicalPath', () => {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'lexicon-canon-')));

  it('follows a symlink to an existing file', async () => {
    const real = path.join(dir, 'real.yaml');
    writeFileSync(real, 'x');
    const link = path.join(dir, 'link.yaml');
    symlinkSync(real, link);
    expect(await canonicalPath(link)).toBe(real);
  });

  it('returns the resolved path when nothing exists', async () => {
    const missing = path.join(dir, 'a', '..', 'missing.yaml');
    expect(await canonicalPath(missing)).toBe(path.join(dir, 'missing.yaml'));
  });

  it('leaves a dangling link as it is', async () => {
    mkdirSync(path.join(dir, 'd'));
    const link = path.join(dir, 'd', 'dangling.yaml');
    symlinkSync(path.join(dir, 'nowhere.yaml'), link);
    expect(await canonicalPath(link)).toBe(link);
  });
});

describe('canonicalPathSync', () => {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'lexicon-canons-')));

  it('agrees with canonicalPath on a link, a missing path and a dangling link', async () => {
    const real = path.join(dir, 'real.yaml');
    writeFileSync(real, 'x');
    const link = path.join(dir, 'link.yaml');
    symlinkSync(real, link);
    const missing = path.join(dir, 'missing.yaml');
    mkdirSync(path.join(dir, 'd'));
    const dangling = path.join(dir, 'd', 'dangling.yaml');
    symlinkSync(path.join(dir, 'nowhere.yaml'), dangling);
    for (const p of [link, missing, dangling]) {
      expect(canonicalPathSync(p)).toBe(await canonicalPath(p));
    }
  });
});

describe('canonicalPathDeep', () => {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'lexicon-canond-')));

  it('realpaths the nearest existing ancestor and keeps the missing suffix', async () => {
    const realDir = path.join(dir, 'realdir');
    mkdirSync(realDir);
    const linkDir = path.join(dir, 'linkdir');
    symlinkSync(realDir, linkDir);
    expect(await canonicalPathDeep(path.join(linkDir, 'missing.yaml'))).toBe(path.join(realDir, 'missing.yaml'));
    expect(await canonicalPathDeep(path.join(linkDir, 'newdir', 'missing.yaml'))).toBe(
      path.join(realDir, 'newdir', 'missing.yaml'),
    );
  });

  it('matches canonicalPath when the whole path exists', async () => {
    const real = path.join(dir, 'real.yaml');
    writeFileSync(real, 'x');
    expect(await canonicalPathDeep(real)).toBe(await canonicalPath(real));
  });

  it('returns the resolved path when no ancestor realpaths differently', async () => {
    const missing = path.join(dir, 'a', '..', 'deep', 'missing.yaml');
    expect(await canonicalPathDeep(missing)).toBe(path.join(dir, 'deep', 'missing.yaml'));
  });
});
