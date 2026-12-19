import { describe, expect, it } from 'vitest';
import { dedupeCaseInsensitive, sameSpelling, spellingKey } from '../src/core/spellings.js';
import { spellingKey as storeSpellingKey } from '../src/core/store.js';

describe('spellingKey', () => {
  it('trims, lowercases and composes to NFC', () => {
    expect(spellingKey('  Café  ')).toBe('café');
    expect(spellingKey('Café')).toBe('café');
    expect(spellingKey('ASHLR.AI')).toBe('ashlr.ai');
    expect(spellingKey('')).toBe('');
  });

  it('is the same fold the store exports', () => {
    expect(storeSpellingKey).toBe(spellingKey);
  });
});

describe('dedupeCaseInsensitive', () => {
  it('trims, drops empties and keeps the first spelling of each folded key', () => {
    expect(dedupeCaseInsensitive(['  Café ', 'café', 'Café', '', '  ', 'tea'])).toEqual(['Café', 'tea']);
    expect(dedupeCaseInsensitive([])).toEqual([]);
  });
});

describe('sameSpelling', () => {
  it('ignores case, surrounding space and Unicode composition', () => {
    expect(sameSpelling('Ashlr.AI', ' ashlr.ai ')).toBe(true);
    expect(sameSpelling('Caf\u00e9', 'Cafe\u0301')).toBe(true);
  });

  it('keeps different spellings apart, including inner whitespace', () => {
    expect(sameSpelling('Ashlr AI', 'Ashlr.AI')).toBe(false);
    expect(sameSpelling('a  b', 'a b')).toBe(false);
  });
});
