/**
 * checkLexiconEdit: the cheap check of the list items a hand edit touched,
 * which lets the prompt hook name a broken edit on the first prompt after it
 * instead of the prompt after the background refresh. Pure strings.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { EDIT_CHECK_MAX_CHARS, checkLexiconEdit } from '../src/core/edit-check.js';
import { addTerm } from '../src/core/index.js';

const lines = ['version: 1', 'terms:'];
for (let i = 0; i < 200; i += 1) lines.push(`  - canonical: Filler${i}word`, `    aliases: [fillerx${i}y, fillerz${i}q]`);
const before = `${lines.join('\n')}\n`;
/** 1-based line of the item for Filler<i>word. */
const itemLine = (i: number): number => 3 + i * 2;

describe('checkLexiconEdit', () => {
  it('passes edits that parse and validate', () => {
    expect(checkLexiconEdit(before, before)).toBeUndefined();
    expect(checkLexiconEdit(before, `${before}  - canonical: Qwertyon\n    aliases: [kwertyon]\n`)).toBeUndefined();
    expect(checkLexiconEdit(before, before.replace('Filler100word', 'Filler100wordz'))).toBeUndefined();
    expect(checkLexiconEdit(before, before.replace('  - canonical: Filler100word\n    aliases: [fillerx100y, fillerz100q]\n', ''))).toBeUndefined();
    expect(checkLexiconEdit(before, before.replace('  - canonical: Filler100word\n', '  - canonical: Filler100word\n    note: |\n      a note\n      - with a dash line\n'))).toBeUndefined();
  });

  it('names a YAML error by its line in the whole file', () => {
    const tab = before.replace('  - canonical: Filler100word\n', '  - canonical: Filler100word\n\tnote: x\n');
    expect(checkLexiconEdit(before, tab)).toBe(`line ${itemLine(100) + 1}: Tabs are not allowed as indentation`);
    expect(checkLexiconEdit(before, before.replace('Filler7word', '"Filler7word'))).toMatch(/^line \d+: Missing closing "quote/);
    // A deleted `- canonical:` line folds its aliases into the item above: a duplicate key.
    expect(checkLexiconEdit(before, before.replace('  - canonical: Filler50word\n', ''))).toMatch(/^line \d+: Map keys must be unique/);
  });

  it('names a schema problem by the line of its term', () => {
    const out = checkLexiconEdit(before, `${before}  - canonical: ""\n`);
    expect(out).toBe(`the term at line ${itemLine(200)}: canonical: must not be empty`);
  });

  it('agrees with a full parse on what it reports', () => {
    const broken = before.replace('    aliases: [fillerx3y, fillerz3q]', '      aliases: [fillerx3y, fillerz3q]');
    expect(checkLexiconEdit(before, broken)).toBeDefined();
    expect(() => parse(broken)).toThrow();
  });

  it('stays out of what it cannot check cheaply', () => {
    // Anchors and aliases may point outside the edited items.
    expect(checkLexiconEdit(before, `${before}  - canonical: Qwertyon\n    aliases: *missing\n`)).toBeUndefined();
    // A second document.
    expect(checkLexiconEdit(before, `${before}---\nterms: [\n`)).toBeUndefined();
    // A paste bigger than the cap.
    let big = '';
    while (big.length <= EDIT_CHECK_MAX_CHARS) big += '  - canonical: Bigword\n    aliases: [bigword\n';
    expect(checkLexiconEdit(before, before + big)).toBeUndefined();
    // A file without a block list that is too big to read whole.
    const flow = `version: 1\nterms: [${'{ canonical: Flowword },'.repeat(2000)}]\n`;
    expect(checkLexiconEdit(flow, flow.replace('Flowword', 'Flowwordz'))).toBeUndefined();
  });

  // Catches: an edit outside the terms list (the version line, settings) had
  // no verdict at all, so a broken header was reported only from the prompt
  // after the background refresh.
  it('gives a verdict for an edit outside the terms list', () => {
    expect(checkLexiconEdit(before, before.replace('version: 1', 'version: [1'))).toMatch(/^line \d+: /);
    expect(() => parse(before.replace('version: 1', 'version: [1'))).toThrow();
    expect(checkLexiconEdit(before, before.replace('version: 1', 'version: 2'))).toMatch(/^version: /);
    const withSettings = `${before}settings:\n  minConfidence: 0.8\n`;
    expect(checkLexiconEdit(before, withSettings)).toBeUndefined();
    expect(checkLexiconEdit(withSettings, withSettings.replace('0.8', '7'))).toMatch(/^settings\.minConfidence: /);
    // A YAML error after the list is named by its line in the whole file.
    const tail = withSettings.replace('  minConfidence: 0.8\n', '  minConfidence: [0.8\n');
    expect(checkLexiconEdit(withSettings, tail)).toMatch(new RegExp(`^line (${lines.length + 2}|${lines.length + 3}): `));
    expect(checkLexiconEdit(before, `# my words\n${before}`)).toBeUndefined();
    // No block terms list, a small file: read whole.
    expect(checkLexiconEdit('version: 1\n', 'version: 1\nfoo: [\n')).toMatch(/^line \d+: /);
    expect(checkLexiconEdit('terms: []\n', 'terms: [{ canonical: "" }]\n')).toBe('the term #1: canonical: must not be empty');
    expect(checkLexiconEdit('terms: []\n', 'terms: [{ canonical: Abc }, { canonical: abc }]\n')).toMatch(/^the term #2: its canonical is already the canonical of the term #1/);
  });

  // Catches: a term the edit added (or renamed) with a canonical another term
  // of the file already holds passed, since only the edited items were read;
  // lexicon doctor fails a canonical defined twice in one lexicon.
  it('catches a canonical the edit duplicates, inside or outside the edited items', () => {
    const note = 'its canonical is already the canonical of the term at line';
    const added = `${before}  - canonical: Filler7word\n    aliases: [kwerty]\n`;
    expect(checkLexiconEdit(before, added)).toBe(
      `the term at line ${itemLine(200)}: ${note} ${itemLine(7)} (a canonical may be defined once per file: merge the two terms or remove one)`,
    );
    // Compared as the store compares canonicals: trimmed, any case, NFC; quoted or not.
    expect(checkLexiconEdit(before, `${before}  - canonical: "FILLER7WORD"\n`)).toContain(`${note} ${itemLine(7)} `);
    expect(checkLexiconEdit(before, `${before}  - canonical: 'filler150word' # again\n`)).toContain(`${note} ${itemLine(150)} `);
    const cafe = `${before}  - canonical: Caf\u00e9\n`;
    expect(checkLexiconEdit(cafe, `${cafe}  - canonical: Cafe\u0301\n`)).toContain(`${note} ${itemLine(200)} `);
    // A rename onto another term's canonical, the other term before or after it.
    expect(checkLexiconEdit(before, before.replace('Filler100word', 'Filler3word'))).toBe(
      `the term at line ${itemLine(100)}: ${note} ${itemLine(3)} (a canonical may be defined once per file: merge the two terms or remove one)`,
    );
    expect(checkLexiconEdit(before, before.replace('Filler100word', 'Filler190word'))).toContain(`${note} ${itemLine(190)} `);
    // Two new items with one canonical.
    expect(checkLexiconEdit(before, `${before}  - canonical: Newword\n  - canonical: newword\n`)).toContain(`${note} ${itemLine(200)} `);
    // The canonical key written after aliases still counts (named by its own line).
    const late = `${before}  - aliases: [lateword]\n    canonical: Lateterm\n`;
    expect(checkLexiconEdit(late, `${late}  - canonical: LATETERM\n`)).toContain(`${note} ${itemLine(200) + 1} `);
    // Text that only looks like a canonical key (inside a block note) is not a term.
    const noted = `${before}  - canonical: Notedword\n    notes: |\n      canonical: Fresh\n`;
    expect(checkLexiconEdit(noted, `${noted}  - canonical: Fresh\n`)).toBeUndefined();
    // A unique canonical passes, and nothing quotes the file's text.
    expect(checkLexiconEdit(before, `${before}  - canonical: Qwertyon\n`)).toBeUndefined();
    expect(checkLexiconEdit(before, added)).not.toContain('Filler7word');
  });

  // The rest of the list is read line by line, not parsed: each other term's
  // `canonical:` value has to be read the way YAML reads it, or a duplicate of
  // a quoted canonical passed and lexicon doctor failed the file later.
  describe('reads the other terms\' canonicals as YAML does', () => {
    const note = 'its canonical is already the canonical of the term at line';
    /** A file whose second item's canonical is written as `value`, and the line of that item. */
    const fileWith = (value: string): { text: string; line: number } => ({
      text: `version: 1\nterms:\n  - canonical: First\n  - canonical: ${value}\n    aliases: [kwy]\n  - canonical: Last\n`,
      line: 4,
    });
    const addItem = (text: string, canonical: string): string => `${text}  - canonical: ${canonical}\n`;

    it.each([
      ['plain, with a comment', 'Ashlr.AI # the company', 'ashlr.ai'],
      ['double-quoted', '"@ashlr/lexicon"', '"@ASHLR/lexicon"'],
      ['double-quoted with a JSON escape and a comment', '"Caf\\u00e9" # cafe', "'café'"],
      ['double-quoted with a YAML-only escape', '"\\x41shlr"', 'ashlr'],
      ['double-quoted holding a quote and a hash', '"Zoë \\"Z\\" # Lee"', "'zoë \"z\" # lee'"],
      ['single-quoted with a doubled quote', "'O''Brien: CEO'", '"o\'brien: ceo"'],
    ])('%s', (_name, value, duplicate) => {
      const { text, line } = fileWith(value);
      expect(parse(text)).toBeTruthy();
      const out = checkLexiconEdit(text, addItem(text, duplicate));
      expect(out).toBe(`the term at line 7: ${note} ${line} (a canonical may be defined once per file: merge the two terms or remove one)`);
    });

    it('does not report a term whose canonical it cannot read off one line', () => {
      for (const value of ['"unterminated', "'unterminated", '!!str Tagged', '[Flow]', '|']) {
        const { text } = fileWith(value);
        expect(checkLexiconEdit(text, addItem(text, 'Fresh'))).toBeUndefined();
      }
      // A quoted value that is not the same spelling is not a duplicate.
      const { text } = fileWith('"Ashlr.AI"');
      expect(checkLexiconEdit(text, addItem(text, '"Ashlr AI"'))).toBeUndefined();
    });

    it('catches a hand-added duplicate of a canonical the store wrote quoted', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-edit-check-'));
      try {
        const globalPath = path.join(dir, 'lexicon.yaml');
        for (const canonical of ['@ashlr/lexicon', '#general', "O'Brien: CEO", '123']) {
          await addTerm({ canonical, aliases: [`alias for ${canonical.length}`] }, { scope: 'global', cwd: dir, globalPath });
        }
        const text = await fs.readFile(globalPath, 'utf8');
        // The store quotes these, so the check has to unquote them.
        expect(text).toContain('canonical: "@ashlr/lexicon"');
        for (const duplicate of ['"@Ashlr/Lexicon"', '"#GENERAL"', '"o\'brien: ceo"', '"123"']) {
          expect(checkLexiconEdit(text, addItem(text, duplicate))).toMatch(new RegExp(`^the term at line \\d+: ${note} \\d+ `));
        }
        expect(checkLexiconEdit(text, addItem(text, '"#random"'))).toBeUndefined();
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });
  });
});
