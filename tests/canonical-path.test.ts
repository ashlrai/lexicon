import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalPath } from '../src/util/repo-path.js';

describe('canonicalPath', () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'lexicon-canon-')));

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
