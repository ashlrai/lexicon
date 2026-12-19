import { describe, expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';
import { mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorCode, isEnoent } from '../src/util/errors.js';
import { filesStampSync, readFileIfPresent, statIfPresentSync } from '../src/util/fs.js';
import { collapseWhitespace, cutAtWordBoundary, escapeRegExp, formatJson, lineEnd, lineStart, plural, stripBom, stripSgr } from '../src/util/text.js';
import { printJson } from '../src/cli/args.js';
import { isMainModule } from '../src/util/entry.js';
import { sha256Hex } from '../src/util/hash.js';
import { sha256Hex as coreSha256Hex } from '../src/core/index.js';
import { nodeChildProcess, nodeCrypto } from '../src/util/builtins.js';
import * as crypto from 'node:crypto';
import * as childProcess from 'node:child_process';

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

describe('escapeRegExp', () => {
  it('escapes every regex metacharacter so the result matches literally', () => {
    expect(escapeRegExp('a.b*c+d?e^f$g{h}(i)[j]k\\l|m')).toBe('a\\.b\\*c\\+d\\?e\\^f\\$g\\{h\\}\\(i\\)\\[j\\]k\\\\l\\|m');
    expect(new RegExp(`^${escapeRegExp('v1.0 (beta)')}$`).test('v1.0 (beta)')).toBe(true);
    expect(new RegExp(`^${escapeRegExp('v1.0 (beta)')}$`).test('v1x0 (beta)')).toBe(false);
  });

  it('leaves plain text alone', () => {
    expect(escapeRegExp('plain text 123')).toBe('plain text 123');
    expect(escapeRegExp('')).toBe('');
  });
});

describe('isMainModule', () => {
  it('is true for process.argv[1] and false for any other module', () => {
    expect(isMainModule(pathToFileURL(process.argv[1]).href)).toBe(true);
    expect(isMainModule(import.meta.url)).toBe(false);
  });

  // Catches: an unresolvable url or a missing entry used to throw instead of answering false.
  it('answers false, not an exception, for paths that do not resolve', () => {
    expect(isMainModule('file:///definitely/not/a/real/module.js')).toBe(false);
    expect(isMainModule('not a url at all')).toBe(false);
  });
});

describe('sha256Hex', () => {
  const ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

  it('hashes a string as UTF-8 and bytes as given, to lowercase hex', () => {
    expect(sha256Hex('abc')).toBe(ABC);
    expect(sha256Hex(Buffer.from('abc'))).toBe(ABC);
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(ABC);
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  // Catches: the core API's sha256Hex drifting from the shared helper.
  it('is the one the core API exports', () => {
    expect(coreSha256Hex).toBe(sha256Hex);
  });
});

describe('lazy builtins', () => {
  // Catches: a getter returning a different module (or a stub) than a static
  // import would, or loading again on every call.
  it('return the same module a static import gives, once', () => {
    expect(nodeCrypto().createHash).toBe(crypto.createHash);
    expect(nodeCrypto()).toBe(nodeCrypto());
    expect(nodeChildProcess().execFileSync).toBe(childProcess.execFileSync);
    expect(nodeChildProcess()).toBe(nodeChildProcess());
  });
});

describe('collapseWhitespace', () => {
  it('collapses runs of any whitespace to one space and trims, keeping case', () => {
    expect(collapseWhitespace('  Ash \t Lur\n\nAI  ')).toBe('Ash Lur AI');
    expect(collapseWhitespace('')).toBe('');
    expect(collapseWhitespace(' \n ')).toBe('');
  });
});

describe('plural', () => {
  it('appends s unless the count is exactly 1', () => {
    expect(plural(1, 'term')).toBe('1 term');
    expect(plural(0, 'term')).toBe('0 terms');
    expect(plural(2, 'term')).toBe('2 terms');
    expect(plural(-1, 'line')).toBe('-1 lines');
  });
});

describe('lineStart / lineEnd', () => {
  const text = 'ab\ncd\nef';

  it('brackets the line holding `at`, first and last lines included', () => {
    expect([lineStart(text, 0), lineEnd(text, 0)]).toEqual([0, 2]);
    expect([lineStart(text, 4), lineEnd(text, 4)]).toEqual([3, 5]);
    expect([lineStart(text, 7), lineEnd(text, 7)]).toEqual([6, 8]);
  });

  it('counts a line break and empty input without going negative', () => {
    expect(lineStart(text, 3)).toBe(3);
    expect(lineStart('x', 0)).toBe(0);
    expect(lineEnd('x', 0)).toBe(1);
    expect(lineEnd('', 0)).toBe(0);
  });
});

describe('formatJson', () => {
  // Catches: a drift between the copies it replaced (exporters, CLI --json
  // output, config writers), which all wrote 2-space JSON plus one newline.
  it('is 2-space JSON with exactly one trailing newline', () => {
    const value = { b: [1, { c: 'x' }], a: null };
    expect(formatJson(value)).toBe(JSON.stringify(value, null, 2) + '\n');
    expect(formatJson({})).toBe('{}\n');
    expect(formatJson('s')).toBe('"s"\n');
  });

  it('printJson writes one formatJson document to stdout and nothing to stderr', () => {
    const out: string[] = [];
    const err: string[] = [];
    printJson({ stdout: (s) => out.push(s), stderr: (s) => err.push(s) }, { ok: true, n: 1 });
    expect(out).toEqual([formatJson({ ok: true, n: 1 })]);
    expect(err).toEqual([]);
  });
});

describe('stripSgr', () => {
  it('removes color and style escapes and keeps the text', () => {
    expect(stripSgr('\x1b[1mbold\x1b[0m and \x1b[31;1mred\x1b[0m')).toBe('bold and red');
    expect(stripSgr('plain')).toBe('plain');
    expect(stripSgr('')).toBe('');
  });

  it('leaves non-SGR escapes alone, as the inline regex it replaced did', () => {
    expect(stripSgr('\x1b[2K\x1b[1mx')).toBe('\x1b[2Kx');
  });
});

describe('cutAtWordBoundary', () => {
  it('cuts after the last whitespace inside lookback without splitting a surrogate pair', () => {
    expect(cutAtWordBoundary('hello world', 20, 10)).toBe(11);
    expect(cutAtWordBoundary('alpha beta gamma', 12, 8)).toBe(11);
    expect(cutAtWordBoundary('abcdefghijkl', 6, 4)).toBe(6);
    expect(cutAtWordBoundary('ab😀cd', 3, 0)).toBe(2);
    expect(cutAtWordBoundary('hello', 0, 10)).toBe(0);
  });
});

describe('readFileIfPresent', () => {
  it('returns bytes by default and text with utf8', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lexicon-fs-'));
    try {
      const file = join(dir, 'a.txt');
      await writeFile(file, 'héllo');
      const bytes = await readFileIfPresent(file);
      expect(Buffer.isBuffer(bytes)).toBe(true);
      expect(bytes?.toString('utf8')).toBe('héllo');
      expect(await readFileIfPresent(file, 'utf8')).toBe('héllo');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('is undefined only for a missing file, and an empty file is not missing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lexicon-fs-'));
    try {
      expect(await readFileIfPresent(join(dir, 'nope'))).toBeUndefined();
      expect(await readFileIfPresent(join(dir, 'nope'), 'utf8')).toBeUndefined();
      await writeFile(join(dir, 'empty'), '');
      expect(await readFileIfPresent(join(dir, 'empty'), 'utf8')).toBe('');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Catches: a catch-all here would read a serve.json that is a directory, or a
  // path under a file, as "not there yet" and let the caller write over it.
  it('throws every failure other than ENOENT as Node raised it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lexicon-fs-'));
    try {
      await expect(readFileIfPresent(dir, 'utf8')).rejects.toMatchObject({ code: 'EISDIR' });
      await writeFile(join(dir, 'file'), 'x');
      const underFile = join(dir, 'file', 'child');
      if (process.platform === 'win32') {
        // Windows itself reports a path under a file as missing (Node raises
        // ENOENT, not ENOTDIR), so there it is the one case passed through as absent.
        await expect(readFile(underFile)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await readFileIfPresent(underFile)).toBeUndefined();
      } else {
        await expect(readFileIfPresent(underFile)).rejects.toMatchObject({ code: 'ENOTDIR' });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('statIfPresentSync', () => {
  it('returns the stats of a file or directory and undefined for any failure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lexicon-fs-'));
    try {
      const file = join(dir, 'f.txt');
      await writeFile(file, 'abc');
      expect(statIfPresentSync(file)?.size).toBe(3);
      expect(statIfPresentSync(dir)?.isDirectory()).toBe(true);
      expect(statIfPresentSync(join(dir, 'nope'))).toBeUndefined();
      // ENOTDIR (a path through a file) is a "no" too, not a throw.
      expect(statIfPresentSync(join(file, 'child'))).toBeUndefined();
      expect(statIfPresentSync('bad\0path')).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('filesStampSync', () => {
  it('stamps size:mtimeMs:ino per file, - for an empty or missing path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lexicon-fs-'));
    try {
      const file = join(dir, 'a.yaml');
      await writeFile(file, 'terms: []\n');
      const st = await stat(file);
      expect(filesStampSync([file, '', join(dir, 'missing')])).toBe(`${st.size}:${st.mtimeMs}:${st.ino}|-|-`);
      expect(filesStampSync([])).toBe('');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('changes when a file is replaced by a rename even at the same size', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lexicon-fs-'));
    try {
      const file = join(dir, 'a.yaml');
      await writeFile(file, 'one');
      const before = filesStampSync([file]);
      await writeFile(join(dir, 'tmp'), 'two');
      await rename(join(dir, 'tmp'), file);
      expect(filesStampSync([file])).not.toBe(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
