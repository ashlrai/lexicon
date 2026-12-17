import { describe, expect, it } from 'vitest';
import { guardYamlImport } from '../src/core/importers/yaml-guard.js';
import { importLexicon } from '../src/core/importers/index.js';
import { nextStepOf } from '../src/util/errors.js';

describe('YAML import complexity guard', () => {
  it('rejects excessive flow nesting before building a syntax tree, with the fix', () => {
    for (const content of ['['.repeat(129), '{ a: '.repeat(129)]) {
      let caught: unknown;
      try { guardYamlImport(content); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/nesting depth/);
      expect(nextStepOf(caught)).toContain('lexicon import <file> --dry-run');
    }
    expect(() => guardYamlImport('['.repeat(128) + ']'.repeat(128))).not.toThrow();
  });

  it('ignores brackets in quoted strings, comments and block scalars', () => {
    for (const value of [JSON.stringify('['.repeat(1000)), "'" + '{'.repeat(1000) + "'", '# ' + '['.repeat(1000), 'value: |\n  ' + '['.repeat(1000)]) {
      expect(() => guardYamlImport(value)).not.toThrow();
    }
  });

  it('ignores brackets after escaped quotes in double-quoted scalars at the nesting limit', () => {
    const scalar = JSON.stringify(`escaped " quote ${'[{'.repeat(129)}${']}'.repeat(129)}`);
    expect(() => guardYamlImport('['.repeat(128) + scalar + ']'.repeat(128))).not.toThrow();

    const closingBrackets = JSON.stringify(`escaped " quote ${']}'.repeat(129)}`);
    expect(() => guardYamlImport('['.repeat(128) + closingBrackets + ', []' + ']'.repeat(128)))
      .toThrow(/nesting depth/);
  });

  it('ignores brackets on both sides of doubled quotes in a single-quoted scalar', () => {
    const scalar = `['${'['.repeat(129)}''${'{'.repeat(129)}']`;
    expect(() => guardYamlImport(scalar)).not.toThrow();
  });

  it('rejects adjacent quoted scalars but allows escapes and separators', () => {
    expect(() => guardYamlImport('""""')).toThrow(/adjacent quoted scalars/);
    let caught: unknown;
    try { guardYamlImport('""""'); } catch (e) { caught = e; }
    expect(nextStepOf(caught)).toContain('comma or colon');
    expect(nextStepOf(caught)).toContain('lexicon import <file> --dry-run');
    for (const value of ['["a", "b"]', "['a''b', 'c']", '"a\\"b"', '"a": "b"']) {
      expect(() => guardYamlImport(value)).not.toThrow();
    }
  });

  it('keeps a normal nested espanso import working', () => {
    expect(importLexicon('matches:\n  - triggers: [":ashler", ":ashlar"]\n    replace: Ashlr.AI\n', 'espanso').terms)
      .toEqual([{ canonical: 'Ashlr.AI', aliases: ['ashler', 'ashlar'], source: 'import' }]);
  });

  it('preserves brackets in a quoted espanso replacement and its triggers', () => {
    const content = 'matches:\n  - triggers: [":bracket", ":brackets"]\n    replace: "Array [item] {value}"\n';
    expect(importLexicon(content, 'espanso').terms)
      .toEqual([{ canonical: 'Array [item] {value}', aliases: ['bracket', 'brackets'], source: 'import' }]);
  });

  it('rejects an empty YAML document without importing terms', () => {
    for (const content of ['', '---\n', '# empty document\n']) {
      expect(() => importLexicon(content, 'espanso'))
        .toThrow('espanso: expected a top-level `matches:` list');
      expect(() => importLexicon(content, 'auto', { filename: 'matches.yaml' }))
        .toThrow('espanso: expected a top-level `matches:` list');
    }
  });
});
