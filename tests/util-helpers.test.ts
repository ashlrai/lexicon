import { describe, expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';
import { unreadableLexiconEdit } from '../src/util/cli-hint.js';
import { errorCode, isEnoent } from '../src/util/errors.js';
import { collapseWhitespace, cutAtWordBoundary, escapeRegExp, stripBom } from '../src/util/text.js';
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

describe('cutAtWordBoundary', () => {
  it('cuts after the last whitespace inside lookback without splitting a surrogate pair', () => {
    expect(cutAtWordBoundary('hello world', 20, 10)).toBe(11);
    expect(cutAtWordBoundary('alpha beta gamma', 12, 8)).toBe(11);
    expect(cutAtWordBoundary('abcdefghijkl', 6, 4)).toBe(6);
    expect(cutAtWordBoundary('ab😀cd', 3, 0)).toBe(2);
    expect(cutAtWordBoundary('hello', 0, 10)).toBe(0);
  });
});

describe('unreadableLexiconEdit', () => {
  it('picks project edit for .lexicon.yaml on POSIX and Windows paths, global edit otherwise, and undefined for non-parse errors', () => {
    expect(unreadableLexiconEdit('Failed to parse lexicon YAML at /repo/.lexicon.yaml: bad')).toBe('lexicon edit --project');
    expect(unreadableLexiconEdit('Invalid lexicon at C:\\Users\\me\\repo\\.lexicon.yaml: bad')).toBe('lexicon edit --project');
    expect(unreadableLexiconEdit('Invalid lexicon at /home/me/.config/lexicon/lexicon.yaml: bad')).toBe('lexicon edit');
    expect(unreadableLexiconEdit('Cannot read lexicon at /repo/.lexicon.yaml: permission denied')).toBeUndefined();
  });
});
