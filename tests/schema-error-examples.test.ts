import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { parseLexicon } from '../src/core/schema.js';

// docs/schema-error-examples.md also carries what used to be
// schema-unicode-error-examples.md, schema-first-invalid-unit.md and
// schema-error-preview.md; every example on the page is checked here.
const doc = readFileSync(new URL('../docs/schema-error-examples.md', import.meta.url), 'utf8');
// The schema's string-rule helpers moved to sanitize.ts; the doc's names are
// checked against the two files' combined source.
const schema =
  readFileSync(new URL('../src/core/schema.ts', import.meta.url), 'utf8') +
  readFileSync(new URL('../src/core/sanitize.ts', import.meta.url), 'utf8');
const examples = [...doc.matchAll(/<!-- schema-example -->\s*```yaml\n([\s\S]*?)\n```\s*```text\n([\s\S]*?)\n```/g)]
  .map((match): [string, string] => [match[1], match[2]]);

describe('documented schema error examples', () => {
  it('keeps every example paired with its expected error', () => {
    expect(examples).toHaveLength(6);
    // A surrogate, a noncharacter, a context entry, settings, a cut preview and an escaped control character.
    const all = examples.map(([yaml, text]) => `${yaml}\n${text}`).join('\n');
    for (const needle of ['\\uD800', '\\uFFFE', 'context[1]', 'settings.packs[0]', '\\uFF…', 'in term "Acme\\tTools"']) {
      expect(all).toContain(needle);
    }
  });

  it.each(examples)('matches the parser for example %#', (yaml, expected) => {
    let message: string | undefined;
    try {
      parseLexicon(parseYaml(yaml));
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      message = error.message;
    }
    expect(message).toBe(expected);
  });

  it('names the source functions it describes', () => {
    for (const fn of ['refuseUnencodable', 'findUnencodableChar', 'showTermName']) {
      expect(doc).toContain(`\`${fn}\``);
      expect(schema).toContain(`function ${fn}`);
    }
    expect(doc).toContain('always the canonical name, even when a\ndifferent field failed');
    expect(doc).toMatch(/not bytes, Unicode code\npoints or graphemes/);
    expect(doc).toContain('[schema limit reference](schema-limit-reference.md)');
  });

  it('lists every term field the unencodable check covers', () => {
    const fields = schema.match(/const TERM_TEXT_FIELDS = \[([^\]]*)\]/)?.[1];
    expect(fields).toBeDefined();
    const names = [...fields!.matchAll(/'(\w+)'/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(0);
    expect(doc).toContain(`covers a term's ${names.slice(0, -1).map((n) => `\`${n}\``).join(', ')}\nand \`${names.at(-1)}\``);
  });

  it('replaces the folded error pages', () => {
    for (const page of [
      'schema-unicode-error-examples.md',
      'schema-first-invalid-unit.md',
      'schema-error-preview.md',
      'schema-error-preview-reference.md',
      'schema-error-name-format.md',
    ]) {
      expect(existsSync(new URL(`../docs/${page}`, import.meta.url))).toBe(false);
    }
  });
});
