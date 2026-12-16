import { describe, expect, it } from 'vitest';
import { errorCode, isEnoent } from '../src/util/errors.js';
import { printJson } from '../src/cli/args.js';
import { formatJson, stripBom, stripSgr } from '../src/util/text.js';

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
