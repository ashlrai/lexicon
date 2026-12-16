import { describe, expect, it } from 'vitest';
import { errorCode, isEnoent } from '../src/util/errors.js';
import { stripBom } from '../src/util/text.js';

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
