import { describe, expect, it } from 'vitest';
import { isRecord } from '../src/util/record.js';

describe('isRecord', () => {
  it('accepts plain and null-prototype objects', () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(Object.create(null))).toBe(true);
  });

  it('rejects null, arrays and primitives, which a config merge must not walk into', () => {
    for (const v of [null, undefined, [], [1], 'x', 0, true, () => ({})]) expect(isRecord(v)).toBe(false);
  });
});
