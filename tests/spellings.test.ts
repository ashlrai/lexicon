import { describe, expect, it } from 'vitest';
import { dedupeCaseInsensitive, spellingKey } from '../src/core/spellings.js';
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
