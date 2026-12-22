/**
 * The markdown importer's contract: it reads back what `lexicon export
 * claude-md` and `lexicon export markdown` write, and the tables and bullets
 * people keep by hand in a CLAUDE.md or AGENTS.md, and leaves the rest of
 * such a file alone.
 */
import { describe, expect, it } from 'vitest';
import { detectImportFormat, importLexicon } from '../src/core/importers/index.js';
import { exportLexicon } from '../src/core/index.js';
import type { Lexicon, Term } from '../src/core/index.js';

const brief = (terms: readonly Term[]) =>
  terms.map((t) => ({
    canonical: t.canonical,
    aliases: t.aliases,
    ...(t.category ? { category: t.category } : {}),
    ...(t.phonetic ? { phonetic: t.phonetic } : {}),
    ...(t.notes ? { notes: t.notes } : {}),
  }));

const md = (content: string) => importLexicon(content, 'markdown');

describe('markdown importer', () => {
  it('imports empty input without terms or errors', () => {
    const result = md('');

    expect(result.format).toBe('markdown');
    expect(result.terms).toEqual([]);
    expect(result.skipped).toEqual([]);
  });

  it('reads the claude-md note cell as category, notes and a trailing phonetic hint', () => {
    const result = md(
      '| Canonical | Sounds like / STT writes | Note |\n| --- | --- | --- |\n' +
        '| Claude | claud, klaud | product (klawd) |\n' +
        '| Clerk |  | brand the auth service |\n',
    );
    expect(brief(result.terms)).toEqual([
      { canonical: 'Claude', aliases: ['claud', 'klaud'], category: 'product', phonetic: 'klawd' },
      { canonical: 'Clerk', aliases: [], category: 'brand', notes: 'the auth service' },
    ]);
  });

  it('reads a hand-written table without outer pipes, as GFM allows', () => {
    const result = md('# Notes\n\nCanonical | Sounds like | Note\n--- | --- | ---\nAshlr.AI | Ashler, Ashlar | brand\nVercel | versel\n\nSome prose | with a pipe.\n');
    expect(brief(result.terms)).toEqual([
      { canonical: 'Ashlr.AI', aliases: ['Ashler', 'Ashlar'], category: 'brand' },
      { canonical: 'Vercel', aliases: ['versel'] },
    ]);
    expect(result.skipped).toEqual([]);
    expect(detectImportFormat('Canonical | Sounds like\n--- | ---\nVercel | versel\n')).toBe('markdown');
  });

  it('does not read a bare "Canonical | ..." line as a table without a separator row under it', () => {
    expect(md('Canonical | is a word we use\nVercel | versel\n').terms).toEqual([]);
  });

  it('takes the name out of bold or code a hand-written cell wraps it in', () => {
    const result = md('| **Canonical** | Sounds like |\n| --- | --- |\n| **Ashlr.AI** | Ashler, `ashlar` |\n| `lexicon` | lexicom |\n');
    expect(brief(result.terms)).toEqual([
      { canonical: 'Ashlr.AI', aliases: ['Ashler', 'ashlar'] },
      { canonical: 'lexicon', aliases: ['lexicom'] },
    ]);
  });

  it('keeps underscores, single asterisks and separate bold runs as written', () => {
    const result = md('| Canonical | Sounds like |\n| --- | --- |\n| __init__ | dunder init |\n| *NSYNC* | in sync |\n| **A** and **B** | a and b |\n');
    expect(result.terms.map((t) => t.canonical)).toEqual(['__init__', '*NSYNC*', '**A** and **B**']);
  });

  it('reads only the Voice lexicon section of a CLAUDE.md that has one', () => {
    const file = [
      '# Project',
      '- **Build**: npm run build',
      '| Canonical | Sounds like |',
      '| --- | --- |',
      '| Outside | o |',
      '## Voice lexicon',
      '| Canonical | Sounds like |',
      '| --- | --- |',
      '| Vercel | versel |',
      '## Commands',
      '- **Test**: npm test',
    ].join('\n');
    expect(brief(md(file).terms)).toEqual([{ canonical: 'Vercel', aliases: ['versel'] }]);
  });

  it('ignores a table whose header is not Canonical, even right after a blank line ends the lexicon table', () => {
    const result = md('| Canonical | Sounds like |\n| --- | --- |\n| Vercel | versel |\n\n| Command | What it does |\n| --- | --- |\n| build | builds it |\n');
    expect(brief(result.terms)).toEqual([{ canonical: 'Vercel', aliases: ['versel'] }]);
  });

  it('names a lexicon table row it cannot read by line, and imports the rest', () => {
    const result = md('| Canonical | Sounds like |\n| --- | --- |\n| Lonely |\n|  | orphan |\n| Vercel | versel |\n');
    expect(brief(result.terms)).toEqual([{ canonical: 'Vercel', aliases: ['versel'] }]);
    expect(result.skipped).toEqual([
      { line: 3, reason: 'table row needs a canonical and an aliases cell' },
      { line: 4, reason: 'empty canonical' },
    ]);
  });

  it('keeps an escaped pipe and a quoted alias holding a comma', () => {
    const result = md('| Canonical | Sounds like |\n| --- | --- |\n| A\\|B | a b |\n| Ashlr.AI | "Ashlar, Inc", Ashler |\n');
    expect(brief(result.terms)).toEqual([
      { canonical: 'A|B', aliases: ['a b'] },
      { canonical: 'Ashlr.AI', aliases: ['Ashlar, Inc', 'Ashler'] },
    ]);
  });

  it('reads bullets, keeping a parenthetical that is not a category as a note', () => {
    const result = md('- **Vercel** (brand): versel, ver cell\n- **Kubernetes** (the cluster): cooper netties\n* **Clerk**\n');
    expect(brief(result.terms)).toEqual([
      { canonical: 'Vercel', aliases: ['versel', 'ver cell'], category: 'brand' },
      { canonical: 'Kubernetes', aliases: ['cooper netties'], notes: 'the cluster' },
      { canonical: 'Clerk', aliases: [] },
    ]);
  });

  it('round-trips both markdown exports, CRLF and a byte order mark included', () => {
    const lexicon: Lexicon = {
      version: 1,
      terms: [
        { canonical: 'Ashlr.AI', aliases: ['Ashler', 'Ashlar, Inc'], category: 'brand', phonetic: 'ASH-ler' },
        { canonical: 'Weird (thing)', aliases: ['w'], notes: 'the CLI (not the app)' },
        { canonical: 'Clerk', aliases: [] },
      ],
    };
    for (const format of ['claude-md', 'markdown'] as const) {
      const text = `\uFEFF${exportLexicon(lexicon, format).replace(/\n/g, '\r\n')}`;
      const back = importLexicon(text, 'auto', { filename: 'CLAUDE.md' });
      expect(back.format).toBe('markdown');
      expect(back.terms.map((t) => [t.canonical, t.aliases])).toEqual([
        ['Ashlr.AI', ['Ashler', 'Ashlar, Inc']],
        ['Clerk', []],
        ['Weird (thing)', ['w']],
      ]);
    }
    const claude = importLexicon(exportLexicon(lexicon, 'claude-md'), 'markdown').terms;
    expect(claude.find((t) => t.canonical === 'Weird (thing)')?.notes).toBe('the CLI (not the app)');
    expect(claude.find((t) => t.canonical === 'Ashlr.AI')?.phonetic).toBe('ASH-ler');
  });
});
