/**
 * suggestTerms / loadVoiceHistory: contract edges the main suite
 * (suggest-terms.test.ts) leaves open: what a history line must hold to be
 * read, how evidence is cut from a long transcript, which terms count as
 * stale, and how a signal cited twice is reported once.
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadVoiceHistory, suggestTerms, voiceHistoryPath } from '../src/core/index.js';
import type { Lexicon, LoadedLexicon, Term, VoiceHistoryEntry } from '../src/core/index.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-09-19T12:00:00.000Z');
const ago = (days: number): string => new Date(NOW - days * DAY).toISOString();

function load(terms: Term[]): LoadedLexicon {
  const lexicon: Lexicon = { version: 1, terms };
  return { merged: lexicon, global: { path: '/tmp/lexicon-suggest-contract/lexicon.yaml', scope: 'global', lexicon, exists: true } };
}

const term = (canonical: string, extra: Partial<Term> = {}): Term => ({ canonical, aliases: [], scope: 'global', ...extra });
const entry = (raw: string, output = raw): VoiceHistoryEntry => ({ at: ago(1), raw, output });

describe('loadVoiceHistory: what makes a line readable', () => {
  let dir = '';
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = '';
  });

  async function readLines(lines: string[]): Promise<VoiceHistoryEntry[]> {
    dir = await mkdtemp(path.join(os.tmpdir(), 'lexicon-history-contract-'));
    const globalPath = path.join(dir, 'lexicon.yaml');
    await mkdir(path.dirname(voiceHistoryPath(globalPath)), { recursive: true });
    await writeFile(voiceHistoryPath(globalPath), `${lines.join('\n')}\n`);
    return loadVoiceHistory(globalPath);
  }

  it('needs string raw and output; everything else is optional', async () => {
    const out = await readLines([
      JSON.stringify({ raw: 'a b', output: 'a b' }),
      JSON.stringify({ at: 5, raw: 'c', output: 'c' }),
      JSON.stringify({ raw: 'no output' }),
      JSON.stringify({ raw: 1, output: 'x' }),
      JSON.stringify(['raw', 'output']),
      JSON.stringify('raw'),
      'null',
    ]);
    expect(out).toEqual([
      { at: '', raw: 'a b', output: 'a b' },
      { at: '', raw: 'c', output: 'c' },
    ]);
  });

  it('keeps timings only when all three are numbers, and the model only when it is a string', async () => {
    const out = await readLines([
      JSON.stringify({ at: 't', raw: 'a', output: 'a', model: 'base.en', ms: { record: 1, transcribe: 2, normalize: 3 } }),
      JSON.stringify({ at: 't', raw: 'b', output: 'b', model: 7, ms: { record: 1, transcribe: '2', normalize: 3 } }),
      JSON.stringify({ at: 't', raw: 'c', output: 'c', ms: 'fast' }),
    ]);
    expect(out[0]).toEqual({ at: 't', raw: 'a', output: 'a', model: 'base.en', ms: { record: 1, transcribe: 2, normalize: 3 } });
    expect(out[1]).toEqual({ at: 't', raw: 'b', output: 'b' });
    expect(out[2]).toEqual({ at: 't', raw: 'c', output: 'c' });
  });
});

describe('suggestTerms: evidence from a long transcript', () => {
  it('shows the stretch around the name, marks both cut ends, and stays within 120 characters', async () => {
    const filler = 'then we went over the quarterly numbers and the hiring plan '.repeat(4);
    const line = `${filler}ask Zorblax Quimby about it ${filler}`;
    const out = await suggestTerms({ loaded: load([]), history: [entry(line), entry(line), entry(line)], now: NOW });
    const s = out.find((x) => x.kind === 'term');
    expect(s?.canonical).toBe('Zorblax Quimby');
    const shown = s?.evidence[0] ?? '';
    expect(shown).toContain('Zorblax Quimby');
    expect(shown.startsWith('…')).toBe(true);
    expect(shown.endsWith('…')).toBe(true);
    expect(Array.from(shown).length).toBeLessThanOrEqual(120);
  });

  it('marks only the cut end when the name sits at the start or the end of the line', async () => {
    const tail = ' and then a great many more words follow that push this line well past the evidence cap so it gets cut at the end';
    const head = 'a great many words come first and push this line well past the evidence cap so it gets cut at the start and then';
    const early = `the Zorblax Quimby${tail}`;
    const late = `${head} the Zorblax Quimby`;
    const a = await suggestTerms({ loaded: load([]), history: [entry(early), entry(early), entry(early)], now: NOW });
    const b = await suggestTerms({ loaded: load([]), history: [entry(late), entry(late), entry(late)], now: NOW });
    const first = a.find((x) => x.kind === 'term')?.evidence[0] ?? '';
    const last = b.find((x) => x.kind === 'term')?.evidence[0] ?? '';
    expect(first.startsWith('…')).toBe(false);
    expect(first.endsWith('…')).toBe(true);
    expect(last.startsWith('…')).toBe(true);
    expect(last.endsWith('…')).toBe(false);
    expect(last).toContain('Zorblax Quimby');
  });
});

describe('suggestTerms: possessives', () => {
  it("reads \"Zorblax Quimby's\" as the name, not as a new term spelled with 's", async () => {
    const history = ["ask Zorblax Quimby's team", "ask Zorblax Quimby's team now", "ask Zorblax Quimby's team again"].map((l) => entry(l));
    const out = await suggestTerms({ loaded: load([]), history, now: NOW });
    expect(out.filter((s) => s.kind === 'term').map((s) => s.canonical)).toEqual(['Zorblax Quimby']);
  });
});

describe('suggestTerms: stale terms', () => {
  const history = [entry('nothing relevant was said today')];
  const stale = async (terms: Term[]): Promise<string[]> =>
    (await suggestTerms({ loaded: load(terms), history, now: NOW })).filter((s) => s.kind === 'stale').map((s) => s.canonical);

  it('flags a never-hit term from the 30th day on, not before', async () => {
    expect(
      await stale([term('Thirty Days', { hits: 0, createdAt: ago(30) }), term('Twenty Nine', { hits: 0, createdAt: ago(29) })]),
    ).toEqual(['Thirty Days']);
  });

  it('leaves out a term that has hits, no creation date, or a date it cannot read', async () => {
    expect(
      await stale([
        term('Has Hits', { hits: 1, createdAt: ago(400) }),
        term('No Date', { hits: 0 }),
        term('Bad Date', { hits: 0, createdAt: 'last tuesday' }),
        term('No Hits Field', { createdAt: ago(400) }),
      ]),
    ).toEqual(['No Hits Field']);
  });

  it('reports the age in days and carries no evidence', async () => {
    const [s] = await suggestTerms({ loaded: load([term('Old Thing', { hits: 0, createdAt: ago(45) })]), history, now: NOW });
    expect(s).toMatchObject({ kind: 'stale', canonical: 'Old Thing', reason: 'never matched in 45 days', count: 0, evidence: [], confidence: 0.3 });
  });

  it('does not call a term stale when one of its aliases was dictated', async () => {
    const out = await suggestTerms({
      loaded: load([term('Zebrafish Labs', { aliases: ['zebra fish labs'], hits: 0, createdAt: ago(90) })]),
      history: [entry('call zebra fish labs back')],
      now: NOW,
    });
    expect(out.filter((s) => s.kind === 'stale')).toEqual([]);
  });
});

describe('suggestTerms: limit and empty lines', () => {
  it('limit 0 returns nothing and a fractional limit is floored', async () => {
    const terms = [1, 2, 3].map((n) => term(`Oldie${n}`, { hits: 0, createdAt: ago(60) }));
    expect(await suggestTerms({ loaded: load(terms), history: [entry('hello')], limit: 0, now: NOW })).toEqual([]);
    expect(await suggestTerms({ loaded: load(terms), history: [entry('hello')], limit: 2.9, now: NOW })).toHaveLength(2);
  });

  it('ignores a dictation whose raw text is blank', async () => {
    const out = await suggestTerms({ loaded: load([]), history: [entry('   ', 'the Zorblax Quimby'), entry('   ', 'the Zorblax Quimby'), entry('  ', 'the Zorblax Quimby')], now: NOW });
    expect(out).toEqual([]);
  });
});
