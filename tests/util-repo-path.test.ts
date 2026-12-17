import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findGitRoot } from '../src/util/repo-path.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('findGitRoot', () => {
  it('walks up to the directory holding .git', () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'lex-root-')));
    dirs.push(root);
    mkdirSync(path.join(root, '.git'));
    mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
    expect(findGitRoot(path.join(root, 'a', 'b'))).toBe(root);
  });

  it('uses the injected exists check and returns undefined at the filesystem root', () => {
    const seen: string[] = [];
    expect(findGitRoot('/x/y', (p) => (seen.push(p), false))).toBeUndefined();
    expect(seen).toEqual([path.join('/x/y', '.git'), path.join('/x', '.git'), path.join('/', '.git')]);
    expect(findGitRoot('/x/y', (p) => p === path.join('/x', '.git'))).toBe(path.resolve('/x'));
  });
});
