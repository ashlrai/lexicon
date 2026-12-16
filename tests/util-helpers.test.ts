import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { errorCode, isEnoent } from '../src/util/errors.js';
import { stripBom } from '../src/util/text.js';
import { isMainModule, realPathOfNearestExisting, realPathOrResolved } from '../src/util/real-path.js';
import { findGitRoot } from '../src/util/repo-path.js';
import { findPackageRoot } from '../src/util/package.js';
import { isBlankOrComment } from '../src/cli/cmd-install.js';

describe('errorCode', () => {
  it('returns the string code of a Node system error', () => {
    expect(errorCode(Object.assign(new Error('nope'), { code: 'EEXIST' }))).toBe('EEXIST');
    expect(errorCode({ code: 'EPERM' })).toBe('EPERM');
  });

  // Catches: the inline `(err as NodeJS.ErrnoException).code` casts it replaced threw a
  // TypeError when the thrown value was null or undefined.
  it('is undefined for anything without a string code, null and undefined included', () => {
    for (const v of [null, undefined, 'ENOENT', 42, new Error('plain'), { code: 2 }, {}]) {
      expect(errorCode(v)).toBeUndefined();
    }
  });

  it('backs isEnoent', () => {
    expect(isEnoent({ code: 'ENOENT' })).toBe(true);
    expect(isEnoent({ code: 'ENOTDIR' })).toBe(false);
    expect(isEnoent(null)).toBe(false);
  });
});

describe('stripBom', () => {
  it('drops one leading byte order mark and nothing else', () => {
    expect(stripBom('﻿{"a":1}')).toBe('{"a":1}');
    expect(stripBom('﻿﻿x')).toBe('﻿x');
    expect(stripBom('a﻿')).toBe('a﻿');
    expect(stripBom('')).toBe('');
    expect(stripBom('plain')).toBe('plain');
  });

  it('matches the /^\\uFEFF/ replace it consolidates', () => {
    for (const s of ['﻿', '﻿hello', 'hello', '\n﻿', '﻿﻿']) {
      expect(stripBom(s)).toBe(s.replace(/^﻿/, ''));
    }
  });
});

describe('real-path helpers', () => {
  let dir: string;
  beforeEach(() => {
    // realpath the temp dir itself: on macOS os.tmpdir() is under the /var -> /private/var link.
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'lexicon-real-path-')));
    mkdirSync(path.join(dir, 'real'));
    writeFileSync(path.join(dir, 'real', 'file.yaml'), 'x');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const symlinksWork = process.platform !== 'win32';

  // Catches: trust.json and hits.json keying one project file under two names
  // (the store and trust copies this replaced had to agree byte for byte).
  it.runIf(symlinksWork)('realPathOrResolved follows a link to an existing file', async () => {
    symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'));
    expect(await realPathOrResolved(path.join(dir, 'link', 'file.yaml'))).toBe(path.join(dir, 'real', 'file.yaml'));
  });

  it('realPathOrResolved makes a missing path absolute without resolving anything', async () => {
    const rel = path.relative(process.cwd(), path.join(dir, 'missing', 'x.yaml'));
    expect(await realPathOrResolved(rel)).toBe(path.join(dir, 'missing', 'x.yaml'));
  });

  it.runIf(symlinksWork)('realPathOrResolved leaves a dangling link as it is', async () => {
    symlinkSync(path.join(dir, 'nowhere'), path.join(dir, 'dangling'));
    expect(await realPathOrResolved(path.join(dir, 'dangling'))).toBe(path.join(dir, 'dangling'));
  });

  // Catches: the export --out guard and the file lock disagreeing on a path that
  // does not exist yet but is reached through a symlinked directory.
  it.runIf(symlinksWork)('realPathOfNearestExisting resolves the existing ancestor and keeps the missing rest', async () => {
    symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'));
    expect(await realPathOfNearestExisting(path.join(dir, 'link', 'new', 'lexicon.yaml'))).toBe(path.join(dir, 'real', 'new', 'lexicon.yaml'));
    expect(await realPathOfNearestExisting(path.join(dir, 'link', 'file.yaml'))).toBe(path.join(dir, 'real', 'file.yaml'));
  });

  it.runIf(symlinksWork)('realPathOfNearestExisting keeps a dangling file link\'s own name', async () => {
    symlinkSync(path.join(dir, 'nowhere'), path.join(dir, 'real', 'dangling'));
    expect(await realPathOfNearestExisting(path.join(dir, 'real', 'dangling'))).toBe(path.join(dir, 'real', 'dangling'));
  });

  it.runIf(symlinksWork)('isMainModule matches the module through a bin symlink and nothing else', () => {
    const mod = path.join(dir, 'real', 'file.yaml');
    symlinkSync(mod, path.join(dir, 'bin'));
    const url = pathToFileURL(mod).href;
    expect(isMainModule(url, path.join(dir, 'bin'))).toBe(true);
    expect(isMainModule(url, mod)).toBe(true);
    expect(isMainModule(url, path.join(dir, 'real'))).toBe(false);
    expect(isMainModule(url, path.join(dir, 'missing'))).toBe(false);
    expect(isMainModule(url, undefined)).toBe(false);
  });
});

describe('findGitRoot', () => {
  it('returns the nearest directory holding .git, walking up from start', () => {
    const root = path.resolve('/repo');
    const has = new Set([path.join(root, '.git')]);
    expect(findGitRoot(path.join(root, 'a', 'b'), (p) => has.has(p))).toBe(root);
    expect(findGitRoot(root, (p) => has.has(p))).toBe(root);
  });

  it('is undefined when no ancestor has .git', () => {
    expect(findGitRoot(path.resolve('/nowhere/deep'), () => false)).toBeUndefined();
  });

  it('defaults to the real filesystem', () => {
    expect(findGitRoot(path.join(process.cwd(), 'src', 'util'))).toBeDefined();
  });
});

describe('findPackageRoot', () => {
  // Catches: core/packs.ts and util/package.ts each carrying a walk; packsDir now uses this one.
  it('finds this package from a module URL and from a path', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    expect(findPackageRoot(import.meta.url)).toBe(root);
    expect(findPackageRoot(path.join(root, 'src', 'core'))).toBe(root);
    expect(findPackageRoot(path.parse(root).root)).toBeUndefined();
  });
});

describe('isBlankOrComment', () => {
  it('is true for blank and #-comment TOML lines only', () => {
    for (const l of ['', '   ', '\t', '# note', '   # indented']) expect(isBlankOrComment(l)).toBe(true);
    for (const l of ['[mcp_servers.lexicon]', 'command = "node"', 'a = 1 # trailing']) expect(isBlankOrComment(l)).toBe(false);
  });
});
