/**
 * jsonc: the contract callers rely on when they edit a user's config.
 * editJsonText(text, next) must always give text that reads back as `next`,
 * and must keep what the user wrote (comments, indentation, tabs, CRLF) when
 * it can. parseJsonc must name the first thing it cannot read.
 */
import { describe, expect, it } from 'vitest';
import { editJsonText, parseJsonc } from '../src/util/jsonc.js';

describe('parseJsonc: structural errors name the problem and its place', () => {
  it.each([
    ['{ 1: 2 }', 'expected a property name or "}" at line 1 column 3'],
    ['{ "a" 1 }', 'expected ":" at line 1 column 7'],
    ['{ "a": 1 "b": 2 }', 'expected "," or "}" at line 1 column 10'],
    ['[1 2]', 'expected "," or "]" at line 1 column 4'],
    ['{ "a": 1', 'expected "," or "}" at line 1 column 9'],
    ['[1, 2', 'expected "," or "]" at line 1 column 6'],
    ['{\n  "a": 1,\n  b: 2\n}', 'expected a property name or "}" at line 3 column 3'],
    ['{ "a": tru }', 'unexpected "t" at line 1 column 8'],
    ['{ "a": 01 }', 'expected "," or "}" at line 1 column 9'],
    ["{ 'a': 1 }", 'expected a property name or "}" at line 1 column 3'],
  ])('%j', (text, message) => {
    expect(() => parseJsonc(text)).toThrow(message);
  });

  it('reads an empty object and array with only comments inside', () => {
    expect(parseJsonc('{ /* nothing */ }')).toEqual({});
    expect(parseJsonc('[ // nothing\n]')).toEqual([]);
  });

  it('lets a last-line comment run to the end of the file without a newline', () => {
    expect(parseJsonc('{"a": 1} // done')).toEqual({ a: 1 });
  });
});

describe('editJsonText: the result always reads back as the requested value', () => {
  const cases: [string, string, unknown][] = [
    ['empty text', '', { a: 1 }],
    ['whitespace only', ' \n ', { a: 1 }],
    ['text that is not JSON', 'this is not json', { a: 1 }],
    ['a changed scalar', '{ "a": 1 }', { a: 2 }],
    ['a scalar turned into an object', '{ "a": 1 }', { a: { b: [1, 2] } }],
    ['an object turned into an array', '{ "a": { "b": 1 } }', { a: [1] }],
    ['a root array grown', '[1, 2]', [1, 2, 3]],
    ['a root array shrunk', '[1, 2, 3]', [1]],
    ['a root array emptied', '[1, 2, 3]', []],
    ['an object emptied', '{ "a": 1, "b": 2 }', {}],
    ['a key added to an empty object', '{}', { a: 1 }],
    ['an element added to an empty array', '[]', [1, { a: 2 }]],
    ['a key added to an inline object with a trailing comma', '{ "a": 1, }', { a: 1, b: 2 }],
    ['keys reordered', '{ "a": 1, "b": 2 }', { b: 2, a: 1 }],
    ['one key removed and another added', '{ "a": 1, "b": 2 }', { a: 1, c: 3 }],
    ['a middle element removed', '[1, 2, 3]', [1, 3]],
    ['elements swapped', '[1, 2, 3]', [3, 2, 1]],
    ['a string with quotes and a newline', '{ "a": "x" }', { a: 'say "hi"\nnow' }],
    ['a null and a boolean', '{ "a": null, "b": true }', { a: false, b: null }],
    ['a value that is not an object at the root', '{ "a": 1 }', 'text'],
  ];

  it.each(cases)('%s', (_name, text, next) => {
    expect(parseJsonc(editJsonText(text, next))).toEqual(next);
  });
});

describe('editJsonText: keeps the file as the user wrote it', () => {
  it('adds a key after the last one in a tab-indented file, tabs and all', () => {
    const text = '{\n\t"a": 1\n}\n';
    const out = editJsonText(text, { a: 1, b: { c: 2 } });
    expect(out).toBe('{\n\t"a": 1,\n\t"b": {\n\t\t"c": 2\n\t}\n}\n');
  });

  it('adds a key to a four-space file in four spaces', () => {
    const out = editJsonText('{\n    "a": 1\n}\n', { a: 1, b: 2 });
    expect(out).toBe('{\n    "a": 1,\n    "b": 2\n}\n');
  });

  it('puts a new key after the trailing comma and keeps the comma style', () => {
    const out = editJsonText('{\n  "a": 1,\n}\n', { a: 1, b: 2 });
    expect(out).toBe('{\n  "a": 1,\n  "b": 2,\n}\n');
  });

  it('leaves a comment closing the last line on that line when a key is added', () => {
    const out = editJsonText('{\n  "a": 1 // the first\n}\n', { a: 1, b: 2 });
    expect(out).toBe('{\n  "a": 1, // the first\n  "b": 2\n}\n');
  });

  it('adds to an inline object or array on the same line', () => {
    expect(editJsonText('{ "a": 1 }', { a: 1, b: 2 })).toBe('{ "a": 1, "b": 2 }');
    expect(editJsonText('{ "list": [1, 2] }', { list: [1, 2, 3] })).toBe('{ "list": [1, 2, 3] }');
  });

  it('fills an empty multi-line object on its own lines and an empty inline one inline', () => {
    expect(editJsonText('{\n}\n', { a: 1 })).toBe('{\n  "a": 1\n}\n');
    expect(editJsonText('{}', { a: 1 })).toBe('{ "a": 1 }');
  });

  it('keeps CRLF line endings on the lines it did not touch', () => {
    const text = '{\r\n  "a": 1,\r\n  "b": 2\r\n}\r\n';
    const out = editJsonText(text, { a: 9, b: 2 });
    expect(out).toBe('{\r\n  "a": 9,\r\n  "b": 2\r\n}\r\n');
  });

  it('removes a key on its own line with its comment and keeps the neighbours', () => {
    const text = '{\n  // keep me\n  "a": 1,\n  "b": 2, // drop me with b\n  "c": 3\n}\n';
    const out = editJsonText(text, { a: 1, c: 3 });
    expect(out).toBe('{\n  // keep me\n  "a": 1,\n  "c": 3\n}\n');
  });

  it('removes the last key together with the comma before it', () => {
    expect(editJsonText('{\n  "a": 1,\n  "b": 2\n}\n', { a: 1 })).toBe('{\n  "a": 1\n}\n');
  });

  it('removes the last key but keeps a trailing comma the file already uses', () => {
    expect(editJsonText('{\n  "a": 1,\n  "b": 2,\n}\n', { a: 1 })).toBe('{\n  "a": 1,\n}\n');
  });

  it('removes keys that share a line with their comma', () => {
    expect(editJsonText('{ "a": 1, "b": 2, "c": 3 }', { a: 1, c: 3 })).toBe('{ "a": 1, "c": 3 }');
    expect(editJsonText('{ "a": 1, "b": 2, "c": 3 }', { a: 1, b: 2 })).toBe('{ "a": 1, "b": 2 }');
    expect(editJsonText('[1, 2, 3]', [1, 2])).toBe('[1, 2]');
  });

  it('removes a run of neighbouring elements in one go', () => {
    expect(editJsonText('[\n  1,\n  2,\n  3,\n  4\n]\n', [1, 4])).toBe('[\n  1,\n  4\n]\n');
  });

  it('empties an array to [] and an object to {} in place', () => {
    expect(editJsonText('{ "a": [1, 2], "b": { "c": 1 } }', { a: [], b: {} })).toBe('{ "a": [], "b": {} }');
  });

  it('keeps a block comment between members when only a later value changes', () => {
    const text = '{\n  "a": 1,\n  /* about b\n     over two lines */\n  "b": 2\n}\n';
    expect(editJsonText(text, { a: 1, b: 3 })).toBe(text.replace('"b": 2', '"b": 3'));
  });

  it('returns text unchanged when nothing differs', () => {
    const text = '// header\n{ "a": [1,2,3], /* c */ "b": {"x":1}, }\n';
    expect(editJsonText(text, { a: [1, 2, 3], b: { x: 1 } })).toBe(text);
  });
});
