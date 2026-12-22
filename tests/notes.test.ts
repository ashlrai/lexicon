import { promises as fs, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXPORT_ALIAS_ROW_FORMATS, EXPORT_FORMATS, exportLexicon } from '../src/core/exporters/index.js';
import {
  emptyExportNote,
  emptyExportReason,
  emptyLexiconNote,
  emptyNormalizeHint,
  emptyStatsNote,
  noTermMatchesNote,
  noTermsYet,
  onlyUntrustedTerms,
  pageTermList,
  skippedProjectNote,
} from '../src/core/notes.js';
import { emptyLexiconHint } from '../src/daemon/clipboard.js';
import { addTerm, findTerm, loadLexicon, readLexiconFile } from '../src/core/store.js';
import { skippedProjectJson } from '../src/cli/io.js';
import { exportNote, lexiconNote, statsNote } from '../src/serve/server.js';
import type { Lexicon, LoadedLexicon } from '../src/core/types.js';

function loadedOf(terms: Lexicon['terms'], skipped?: 'untrusted' | 'changed'): Pick<LoadedLexicon, 'merged' | 'projectTrust' | 'skippedProject'> {
  return {
    merged: { version: 1, terms },
    ...(skipped ? { projectTrust: skipped, skippedProject: { path: '/repo/.lexicon.yaml' } as LoadedLexicon['skippedProject'] } : {}),
  };
}

const bare = [{ canonical: 'Quokka', aliases: [], category: 'product' as const }];
const aliased = [{ canonical: 'Ashlr.AI', aliases: ['Ashler'], category: 'brand' as const }];

// The CLI, the MCP server and the local API built these notes from copies of
// one another's wording, so a change to one surface left the others behind
// (`lexicon export csv --limit 5` lost its "no rows" note that way).
describe('core notes', () => {
  it('emptyExportReason names why an export is empty, the same for every surface', () => {
    expect(emptyExportReason(loadedOf([]), 'csv')).toBe('no-terms');
    expect(emptyExportReason(loadedOf([], 'untrusted'), 'csv')).toBe('only-untrusted');
    expect(emptyExportReason(loadedOf(aliased), 'csv', { categories: ['person'] })).toBe('no-match');
    expect(emptyExportReason(loadedOf(bare), 'csv')).toBe('no-rows');
    // --limit counts only terms with an alias for an alias-row format, so none is exported.
    expect(emptyExportReason(loadedOf(bare), 'csv', { limit: 5 })).toBe('no-rows');
    expect(emptyExportReason(loadedOf(bare), 'json', { limit: 5 })).toBeUndefined();
    expect(emptyExportReason(loadedOf(aliased), 'csv', { categories: ['brand'], limit: 1 })).toBeUndefined();
  });

  it('reports a skipped project before export filters or format-specific empty rows', () => {
    for (const trust of ['untrusted', 'changed'] as const) {
      const loaded = loadedOf([], trust);
      for (const format of EXPORT_FORMATS) {
        expect(emptyExportReason(loaded, format, { categories: ['person'], limit: 1 })).toBe('only-untrusted');
        expect(exportNote(loaded, format, { categories: ['person'], limit: 1 })).toBe(
          emptyExportNote('only-untrusted', { format, filter: '?category=person' }),
        );
      }
    }
  });

  it('does not report an empty JSON export for a term without aliases', () => {
    const loaded = loadedOf(bare);
    expect(JSON.parse(exportLexicon(loaded.merged, 'json')).terms).toEqual(bare);
    expect(emptyExportReason(loaded, 'json')).toBeUndefined();
    expect(exportNote(loaded, 'json', {})).toBeUndefined();
  });

  // Catches: a lexicon that has an alias being told "No exported term has an
  // alias" (the no-rows note), for any alias-row format, any surface.
  it('does not say aliases are absent when the lexicon has one', () => {
    const mixed = [...bare, ...aliased];
    for (const format of EXPORT_ALIAS_ROW_FORMATS) {
      expect(emptyExportReason(loadedOf(aliased), format)).toBeUndefined();
      expect(emptyExportReason(loadedOf(mixed), format)).toBeUndefined();
      expect(emptyExportReason(loadedOf(mixed), format, { limit: 1 })).toBeUndefined();
      expect(exportNote(loadedOf(mixed), format, { limit: 1 })).toBeUndefined();
      // Filtering mixed categories must inspect the selected term, not the first term.
      expect(emptyExportReason(loadedOf(mixed), format, { categories: ['brand'], limit: 1 })).toBeUndefined();
      expect(exportNote(loadedOf(mixed), format, { categories: ['brand'], limit: 1 })).toBeUndefined();
      expect(emptyExportReason(loadedOf(mixed), format, { categories: ['product'] })).toBe('no-rows');
    }
    // A blank alias is no alias: the note still fires, but an extra real one clears it.
    const blank = [{ canonical: 'Quokka', aliases: ['  '], category: 'product' as const }];
    expect(emptyExportReason(loadedOf(blank), 'csv')).toBe('no-rows');
    expect(emptyExportReason(loadedOf([...blank, ...aliased]), 'csv')).toBeUndefined();
    // The populated, aliased lexicon is not empty for stats, list or normalize either.
    expect(emptyStatsNote(loadedOf(aliased))).toBeUndefined();
    expect(emptyLexiconHint(loadedOf(aliased))).toBeUndefined();
    expect(lexiconNote(loadedOf(aliased))).toBeUndefined();
    expect(statsNote(loadedOf(aliased))).toBeUndefined();
  });

  it('keeps the wording each surface printed before the builders were shared', () => {
    expect(emptyExportNote('no-terms', { format: 'csv', filter: '' })).toBe(
      'The lexicon has no terms yet, so the export is empty; run `lexicon setup`, or add one with: lexicon learn <heard> <meant>.',
    );
    expect(emptyExportNote('only-untrusted', { format: 'csv', filter: '' })).toBe(
      'The export is empty: the only terms are in the untrusted project lexicon, which was left out; review it and run `lexicon trust`.',
    );
    expect(emptyExportNote('no-match', { format: 'csv', filter: '--category person' })).toBe(
      "No term matched --category person, so the export is empty; lexicon list shows each term's category.",
    );
    expect(emptyExportNote('no-rows', { format: 'wispr', filter: '', steps: { 'no-rows': 'add_term with aliases adds some.' } })).toBe(
      'No exported term has an alias, and wispr writes one row per alias, so the export has no rows; add_term with aliases adds some.',
    );
    expect(emptyLexiconNote()).toBe('The lexicon has no terms yet; add one with: lexicon add "Ashlr.AI" Ashler, or run `lexicon setup`.');
    expect(emptyStatsNote(loadedOf([]))).toBe(
      'The lexicon has no terms yet, so nothing is corrected or counted; run `lexicon setup`, or add one with: lexicon learn <heard> <meant>.',
    );
    expect(emptyStatsNote(loadedOf([], 'untrusted'))).toBeUndefined();
    expect(skippedProjectNote(loadedOf(aliased, 'changed'), 'Its terms are not in the counts.')).toBe(
      'The project .lexicon.yaml changed since it was trusted and was not loaded; review it and run `lexicon trust` again. Its terms are not in the counts.',
    );
    expect(skippedProjectNote(loadedOf(aliased, 'untrusted'), undefined, { who: 'the user can ', trust: '`lexicon trust`' })).toBe(
      'An untrusted project .lexicon.yaml exists and was not loaded; the user can review it and run `lexicon trust` to enable it.',
    );
    expect(skippedProjectNote(loadedOf(aliased))).toBeUndefined();
  });

  it('the CLI and the local API give the same sentences', () => {
    const skipped = loadedOf(aliased, 'untrusted');
    expect(lexiconNote(skipped)).toBe(skippedProjectJson(skipped).note);
    expect(statsNote(skipped)).toBe(skippedProjectJson(skipped, 'Its terms are not in the counts.').note);
    expect(lexiconNote(loadedOf([]))).toBe(emptyLexiconNote());
    expect(statsNote(loadedOf([]))).toBe(emptyStatsNote(loadedOf([])));
    expect(exportNote(loadedOf(bare), 'csv', { limit: 5 })).toBe(emptyExportNote('no-rows', { format: 'csv', filter: '' }));
    expect(exportNote(loadedOf(aliased), 'csv', { categories: ['person'] })).toBe(
      "No term matched ?category=person, so the export is empty; lexicon list shows each term's category.",
    );
  });

  it('the clipboard daemon, POST /normalize and the MCP note keep their wording', () => {
    expect(emptyLexiconHint(loadedOf([]))).toBe('the lexicon has no terms yet; run `lexicon setup`, or add one with: lexicon learn <heard> <meant>');
    expect(emptyLexiconHint(loadedOf([], 'untrusted'))).toBe(
      'the project lexicon is not trusted, so its terms were not used; review it and run `lexicon trust`',
    );
    expect(emptyLexiconHint(loadedOf(bare))).toBeUndefined();
    expect(emptyNormalizeHint(loadedOf([]))).toBe(
      'The lexicon has no terms yet, so nothing can be corrected; run `lexicon setup`, or add one with: lexicon learn <heard> <meant>.',
    );
    expect(emptyNormalizeHint(loadedOf([], 'untrusted'))).toBe(
      'Nothing can be corrected: the only terms are in the untrusted project lexicon, which was not loaded; review it and run `lexicon trust`.',
    );
    expect(noTermsYet({ lower: true, so: 'there is nothing to remove' })).toBe('the lexicon has no terms yet, so there is nothing to remove');
    expect(onlyUntrustedTerms('is not loaded')).toBe('the only terms are in the untrusted project lexicon, which is not loaded');
  });

  // Catches: `lexicon list --json` saying "2 terms in all" where MCP
  // list_terms said "the lexicon has 2 terms in all": two copies of the
  // sentence had already drifted apart.
  it('words a filter that matched nothing the same for the CLI and MCP', () => {
    expect(noTermMatchesNote({ filter: '--category product', filters: 1, total: 2 })).toBe(
      'No term matches --category product; the lexicon has 2 terms in all, which lexicon list without it shows.',
    );
    expect(noTermMatchesNote({ filter: 'the category and query given', filters: 2, total: 1, lister: { name: 'list_terms', verb: 'returns' } })).toBe(
      'No term matches the category and query given; the lexicon has 1 term in all, which list_terms without them returns.',
    );
  });

  // Catches: a term `notes` written through addTerm losing or altering
  // non-ASCII text on the way through the YAML file (quoting, escaping or a
  // normalisation form change), so the agent reads back something other than
  // what the user wrote.
  it('round-trips a Unicode term note through the lexicon file unchanged', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-notes-'));
    try {
      const globalPath = path.join(dir, 'lexicon.yaml');
      const note = 'Café ☕ naïve 👍🏽 مرحبا 🚀';
      await addTerm({ canonical: 'Quokka', aliases: ['Quok'], notes: note }, { cwd: dir, globalPath });
      const loaded = await loadLexicon({ cwd: dir, globalPath });
      expect(findTerm(loaded.merged, 'Quokka')?.notes).toBe(note);
      const file = await readLexiconFile(globalPath, 'global');
      expect(findTerm(file.lexicon, 'Quokka')?.notes).toBe(note);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('round-trips literal TODO, FIXME and HACK text in a term note unchanged', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-notes-markers-'));
    try {
      const globalPath = path.join(dir, 'lexicon.yaml');
      const note = 'TODO: fake task; FIXME: fake issue; HACK: fake workaround.';
      await addTerm({ canonical: 'FakeQuokka', aliases: ['fake quokka'], notes: note }, { cwd: dir, globalPath });
      const loaded = await loadLexicon({ cwd: dir, globalPath });
      expect(findTerm(loaded.merged, 'FakeQuokka')?.notes).toBe(note);
      const file = await readLexiconFile(globalPath, 'global');
      expect(findTerm(file.lexicon, 'FakeQuokka')?.notes).toBe(note);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // Catches: a surface spelling the "no terms yet", "only terms are in the
  // untrusted project lexicon" or "No term matches" sentence itself again, outside core/notes.ts,
  // where the next rewording would leave it behind.
  it('no other source file spells the shared openings itself', () => {
    const root = path.resolve(__dirname, '../src');
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.ts')) files.push(full);
      }
    };
    walk(root);
    const copies = files
      .filter((f) => f !== path.join(root, 'core', 'notes.ts'))
      .filter((f) => /lexicon has no terms yet|only terms are in the untrusted project lexicon|No term matches/.test(readFileSync(f, 'utf8')))
      .map((f) => path.relative(root, f));
    expect(copies).toEqual([]);
  });
});

describe('pageTermList on numbers a caller got wrong', () => {
  const items = [1, 2, 3, 4, 5];

  it('returns the list untouched, with no page, when no page was asked for', () => {
    expect(pageTermList(items)).toEqual({ items });
  });

  it('pages in order and names the next offset only while terms remain', () => {
    expect(pageTermList(items, { limit: 2 })).toEqual({ items: [1, 2], page: { offset: 0, limit: 2, returned: 2, nextOffset: 2 } });
    expect(pageTermList(items, { offset: 3, limit: 2 })).toEqual({ items: [4, 5], page: { offset: 3, limit: 2, returned: 2 } });
    expect(pageTermList(items, { offset: 9 })).toEqual({ items: [], page: { offset: 9, returned: 0 } });
  });

  // Catches: offset -1 sliced from the end (returned the last term) and a
  // fractional offset reported a fractional nextOffset.
  it('treats a negative, fractional or NaN offset or limit as a whole count of at least 0', () => {
    expect(pageTermList(items, { offset: -1 }).items).toEqual(items);
    expect(pageTermList(items, { offset: 1.5, limit: 2 })).toEqual({ items: [2, 3], page: { offset: 1, limit: 2, returned: 2, nextOffset: 3 } });
    expect(pageTermList(items, { offset: Number.NaN }).page?.offset).toBe(0);
    expect(pageTermList(items, { limit: -1 })).toEqual({ items: [], page: { offset: 0, limit: 0, returned: 0 } });
  });
});
