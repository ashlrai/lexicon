/**
 * suggestTerms(): the five suggestion kinds mined from a fabricated voice
 * history, ranking, dedupe, evidence sanitization, empty inputs, the
 * performance budget, and `lexicon suggest` (runSuggest) against mocked
 * collaborators.
 */
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Counts evidence snippets built (each one goes through sanitizeForDisplay
 * once), so the performance suite can check a bucket's evidence is built only
 * while the bucket still has room. Behaviour is unchanged.
 */
const snippets = vi.hoisted(() => ({ count: 0 }));
vi.mock('../src/core/schema.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/core/schema.js')>();
  return {
    ...real,
    sanitizeForDisplay: (s: string) => {
      snippets.count += 1;
      return real.sanitizeForDisplay(s);
    },
  };
});
import { runSuggest } from '../src/cli/cmd-suggest.js';
import type { SuggestDeps } from '../src/cli/cmd-suggest.js';
import { UNEXPECTED_ERROR_NEXT_STEP } from '../src/util/errors.js';
import type { PromptChoice, Prompter } from '../src/cli/prompt.js';
import { makeIO } from './helpers.js';
import {
  AUTO_APPLY_CONFIDENCE,
  ProjectTrustError,
  STALE_AFTER_DAYS,
  loadVoiceHistory,
  VOICE_HISTORY_READ_MAX_BYTES,
  normalize,
  suggestTerms,
  voiceHistoryPath,
} from '../src/core/index.js';
import type {
  Lexicon,
  LoadedLexicon,
  SuggestInput,
  Term,
  TermSuggestion,
  VoiceHistoryEntry,
} from '../src/core/index.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-09-19T12:00:00.000Z');
const OLD = new Date(NOW - 90 * DAY).toISOString();
const FRESH = new Date(NOW - 2 * DAY).toISOString();

function makeLexicon(extra: Term[] = [], locusNever: string[] = []): Lexicon {
  return {
    version: 1,
    terms: [
      { canonical: 'Ashlr.AI', aliases: ['Ashler', 'Ashlar'], category: 'brand', hits: 5, createdAt: OLD, scope: 'global' },
      { canonical: 'Vercel', aliases: [], hits: 2, createdAt: OLD, scope: 'global' },
      { canonical: 'Locus', aliases: [], hits: 1, createdAt: OLD, never: locusNever, scope: 'global' },
      { canonical: 'Mason Wyatt', aliases: ['Mason Wyeth'], category: 'person', hits: 4, createdAt: OLD, scope: 'global' },
      // Old, never hit, never dictated: stale.
      { canonical: 'Zebrafish Labs', aliases: ['zebra fish labs'], hits: 0, createdAt: OLD, scope: 'global' },
      // Old, never hit, but dictated: not stale.
      { canonical: 'Quokka', aliases: [], hits: 0, createdAt: OLD, scope: 'global' },
      // Never hit but young: not stale.
      { canonical: 'Newling', aliases: [], hits: 0, createdAt: FRESH, scope: 'global' },
      ...extra,
    ],
  };
}

function load(lexicon: Lexicon, globalPath = '/tmp/lexicon-suggest-test/lexicon.yaml'): LoadedLexicon {
  return { merged: lexicon, global: { path: globalPath, scope: 'global', lexicon, exists: true } };
}

/** A history entry; `output` defaults to `raw` (nothing was corrected when it was recorded). */
function entry(raw: string, output = raw): VoiceHistoryEntry {
  return { at: '2026-09-10T00:00:00.000Z', raw, output, model: 'base.en', ms: { record: 1, transcribe: 2, normalize: 3 } };
}

/** The spec's history: one line per signal, repeated as the thresholds require. */
function makeHistory(): VoiceHistoryEntry[] {
  return [
    // Uncorrected garble, twice: alias suggestion.
    entry('ping ashlur about it'),
    entry('did ashlur reply yet'),
    // Corrected by a phonetic guess three times: promote to an exact alias.
    entry('deploy to versal', 'deploy to Vercel'),
    entry('deploy to versal now', 'deploy to Vercel now'),
    entry('deploy to versal tonight', 'deploy to Vercel tonight'),
    // A new name, three times, mid-sentence: term suggestion.
    entry('talk to Siobhan Reilly'),
    entry('talk to Siobhan Reilly about the launch'),
    entry('i pinged Siobhan Reilly again'),
    // An ordinary word rewritten under an older rule (the current matcher leaves "lacks" alone): never.
    entry('the process lacks locks', 'the process Locus locks'),
    // Known term dictated correctly: keeps Quokka from going stale, proposes nothing.
    entry('ask Quokka about the quokka photos'),
    // Part of an existing multi-word canonical: not a new term.
    entry('mason wyeth is here', 'Mason Wyatt is here'),
    entry('tell Mason first'),
    entry('tell Mason first'),
    entry('tell Mason first'),
  ];
}

function find(list: readonly TermSuggestion[], kind: TermSuggestion['kind'], canonical: string, alias?: string): TermSuggestion | undefined {
  return list.find(
    (s) => s.kind === kind && s.canonical.toLowerCase() === canonical.toLowerCase() && (alias === undefined || s.alias?.toLowerCase() === alias.toLowerCase()),
  );
}

function rankOf(s: TermSuggestion): number {
  return s.confidence * Math.log(1 + Math.max(s.count, 1));
}

// ---------------------------------------------------------------------------
// suggestTerms
// ---------------------------------------------------------------------------

describe('suggestTerms: kinds', () => {
  let out: TermSuggestion[];
  beforeAll(async () => {
    out = await suggestTerms({ loaded: load(makeLexicon()), history: makeHistory(), now: NOW });
  });

  it('the fixture matcher leaves "lacks" and "ashlur" alone, so the history is consistent with the current rules', () => {
    expect(normalize('the process lacks locks', makeLexicon()).changed).toBe(false);
    expect(normalize('deploy to versal', makeLexicon()).replacements[0]).toMatchObject({ canonical: 'Vercel', reason: 'phonetic' });
  });

  it('proposes an uncorrected recurring garble as an alias of the term it sounds like', () => {
    const s = find(out, 'alias', 'Ashlr.AI', 'ashlur');
    expect(s).toBeDefined();
    expect(s?.count).toBe(2);
    expect(s?.confidence).toBeGreaterThanOrEqual(0.7);
    expect(s?.confidence).toBeLessThan(AUTO_APPLY_CONFIDENCE);
    expect(s?.evidence).toEqual(['ping ashlur about it', 'did ashlur reply yet']);
    expect(s?.reason).toMatch(/uncorrected 2 times/);
  });

  it('proposes promoting a repeated phonetic guess to an exact alias', () => {
    const s = find(out, 'alias', 'Vercel', 'versal');
    expect(s).toBeDefined();
    expect(s?.count).toBe(3);
    expect(s?.reason).toBe('the matcher would guess this as Vercel (3 times in history); make it an exact alias');
    expect(s?.confidence).toBeGreaterThanOrEqual(AUTO_APPLY_CONFIDENCE);
    expect(s?.evidence).toHaveLength(3);
  });

  it('proposes a recurring capitalized name that is not in the lexicon as a new term, with aliases', () => {
    const s = find(out, 'term', 'Siobhan Reilly');
    expect(s).toBeDefined();
    expect(s?.count).toBe(3);
    expect(s?.aliases?.length).toBeGreaterThan(0);
    expect(s?.aliases).not.toContain('Siobhan Reilly');
    expect(s?.evidence[0]).toBe('talk to Siobhan Reilly');
  });

  it('proposes protecting an ordinary word that an older rule rewrote to a term', () => {
    const s = find(out, 'never', 'Locus', 'lacks');
    expect(s).toBeDefined();
    expect(s?.count).toBe(1);
    expect(s?.confidence).toBeGreaterThanOrEqual(0.5);
    expect(s?.confidence).toBeLessThanOrEqual(0.7);
    expect(s?.reason).toMatch(/^ordinary word rewritten by guess/);
    expect(s?.evidence).toEqual(['the process lacks locks']);
  });

  it('flags an old never-hit term whose spellings never occur in the history as stale', () => {
    const s = find(out, 'stale', 'Zebrafish Labs');
    expect(s).toBeDefined();
    expect(s?.confidence).toBe(0.3);
    expect(s?.count).toBe(0);
    expect(s?.reason).toBe('never matched in 90 days');
    expect(find(out, 'stale', 'Quokka')).toBeUndefined();
    expect(find(out, 'stale', 'Newling')).toBeUndefined();
    expect(find(out, 'stale', 'Ashlr.AI')).toBeUndefined();
  });

  it('never proposes an ordinary word as an alias, nor a lexicon word or a part of one as a new term', () => {
    expect(find(out, 'alias', 'Locus', 'lacks')).toBeUndefined();
    expect(find(out, 'term', 'Quokka')).toBeUndefined();
    expect(find(out, 'term', 'Mason')).toBeUndefined();
    expect(find(out, 'term', 'Mason Wyatt')).toBeUndefined();
    expect(out.filter((s) => s.kind === 'term').map((s) => s.canonical)).toEqual(['Siobhan Reilly']);
  });

  it('ranks by confidence * log(1 + count), descending', () => {
    for (let i = 1; i < out.length; i++) expect(rankOf(out[i - 1])).toBeGreaterThanOrEqual(rankOf(out[i]));
    expect(out[out.length - 1].kind).toBe('stale');
  });

  it('skips a never-word the term already protects', async () => {
    const list = await suggestTerms({ loaded: load(makeLexicon([], ['lacks'])), history: makeHistory(), now: NOW });
    expect(find(list, 'never', 'Locus', 'lacks')).toBeUndefined();
    expect(find(list, 'alias', 'Vercel', 'versal')).toBeDefined();
  });
});

describe('suggestTerms: the file each suggestion touches', () => {
  // Without it an agent cannot tell the user which lexicon file accepting a
  // suggestion would edit.
  it('names the project file for a project term and the global file otherwise', async () => {
    const lexicon = makeLexicon();
    const ashlr = lexicon.terms.find((t) => t.canonical === 'Ashlr.AI')!;
    ashlr.scope = 'project';
    const loaded: LoadedLexicon = {
      ...load(lexicon),
      project: { path: '/tmp/lexicon-suggest-test/repo/.lexicon.yaml', scope: 'project', lexicon: { version: 1, terms: [ashlr] }, exists: true },
    };
    const out = await suggestTerms({ loaded, history: makeHistory(), now: NOW, limit: 100 });
    expect(find(out, 'alias', 'Ashlr.AI', 'ashlur')).toMatchObject({ scope: 'project', path: '/tmp/lexicon-suggest-test/repo/.lexicon.yaml' });
    expect(find(out, 'alias', 'Vercel', 'versal')).toMatchObject({ scope: 'global', path: '/tmp/lexicon-suggest-test/lexicon.yaml' });
    expect(find(out, 'stale', 'Zebrafish Labs')).toMatchObject({ scope: 'global', path: '/tmp/lexicon-suggest-test/lexicon.yaml' });
    expect(find(out, 'term', 'Siobhan Reilly')).toMatchObject({ scope: 'global', path: '/tmp/lexicon-suggest-test/lexicon.yaml' });
    for (const s of out) expect(s.path).toBeDefined();
  });
});

describe('suggestTerms: dedupe, evidence, limits, empty input', () => {
  it('returns one deterministic term suggestion for repeated occurrences of a candidate', async () => {
    const history = [
      entry('talk to Siobhan Reilly'),
      entry('talk to Siobhan Reilly'),
      entry('ask Siobhan Reilly tomorrow'),
      entry('talk to Siobhan Reilly'),
    ];
    const input = { loaded: load({ version: 1 as const, terms: [] }), history, now: NOW };
    const out = await suggestTerms(input);
    const candidates = out.filter((s) => s.kind === 'term' && s.canonical === 'Siobhan Reilly');
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      count: 4,
      reason: 'capitalized name seen 4 times in transcripts and not in the lexicon',
      evidence: ['talk to Siobhan Reilly', 'ask Siobhan Reilly tomorrow'],
    });
    expect(await suggestTerms(input)).toEqual(out);
  });

  it('reports one alias suggestion per (canonical, alias) even when several signals cite it', async () => {
    const history = [
      ...makeHistory(),
      // The same garble, guessed by the current matcher when recorded (promotion signal) and left alone elsewhere.
      entry('ashlur is down', 'Ashlr.AI is down'),
      entry('ashlur is down', 'Ashlr.AI is down'),
      entry('ashlur is down', 'Ashlr.AI is down'),
    ];
    const out = await suggestTerms({ loaded: load(makeLexicon()), history, now: NOW });
    const ashlur = out.filter((s) => s.kind === 'alias' && s.alias?.toLowerCase() === 'ashlur');
    expect(ashlur).toHaveLength(1);
    // The current matcher guesses "ashlur" on all five lines (the two that were recorded uncorrected
    // came from an older lexicon), so the promotion signal wins and the count is not 2 + 5.
    expect(ashlur[0].count).toBe(5);
    expect(ashlur[0].confidence).toBeGreaterThanOrEqual(AUTO_APPLY_CONFIDENCE);
    expect(ashlur[0].reason).toBe('the matcher would guess this as Ashlr.AI (5 times in history); make it an exact alias');
    expect(ashlur[0].evidence).toContain('ping ashlur about it');
    expect(ashlur[0].evidence).toContain('ashlur is down');
    expect(ashlur[0].evidence.length).toBeLessThanOrEqual(5);
  });

  it('sanitizes evidence: no control characters, at most 120 characters, at most 5 snippets', async () => {
    const long = `${'blah '.repeat(60)}ashlur ${'more '.repeat(40)}`;
    const history = [
      entry('ping ashlur \x1b[31mabout\x1b[0m it\x07\n'),
      entry(long),
      ...[1, 2, 3, 4, 5, 6].map((i) => entry(`note ${i} ashlur`)),
    ];
    const out = await suggestTerms({ loaded: load(makeLexicon()), history, now: NOW });
    const s = find(out, 'alias', 'Ashlr.AI', 'ashlur');
    expect(s).toBeDefined();
    expect(s?.count).toBe(8);
    expect(s?.evidence.length).toBeLessThanOrEqual(5);
    for (const e of s?.evidence ?? []) {
      expect(e).not.toMatch(/[\x00-\x1f\x7f]/);
      expect(Array.from(e).length).toBeLessThanOrEqual(120);
    }
    expect(s?.evidence[0]).toBe('ping ashlur about it');
    expect(s?.evidence[1]).toContain('ashlur');
    expect(s?.evidence[1]?.length).toBeLessThanOrEqual(120);
  });

  it('caps the list at `limit` (default 20)', async () => {
    const history: VoiceHistoryEntry[] = [];
    for (let i = 0; i < 30; i++) for (let k = 0; k < 3; k++) history.push(entry(`talk to Person${i}name Surname${i}x`));
    const all = await suggestTerms({ loaded: load(makeLexicon()), history, now: NOW, limit: 100 });
    expect(all.length).toBeGreaterThan(20);
    const capped = await suggestTerms({ loaded: load(makeLexicon()), history, now: NOW });
    expect(capped).toHaveLength(20);
    const five = await suggestTerms({ loaded: load(makeLexicon()), history, now: NOW, limit: 5 });
    expect(five).toHaveLength(5);
    expect(five).toEqual(all.slice(0, 5));
  });

  it('returns nothing for an empty lexicon and empty history', async () => {
    expect(await suggestTerms({ loaded: load({ version: 1, terms: [] }), history: [], now: NOW })).toEqual([]);
  });

  it('returns no suggestions for empty-text history entries against an empty lexicon', async () => {
    const history = [entry(''), entry('   '), entry('\n\t')];
    const out = await suggestTerms({ loaded: load({ version: 1, terms: [] }), history, now: NOW });
    expect(out).toEqual([]);
    expect(out).toHaveLength(0);
  });

  it('returns no suggestions for empty input even with an explicit limit', async () => {
    const out = await suggestTerms({ loaded: load({ version: 1, terms: [] }), history: [], now: NOW, limit: 5 });
    expect(out).toEqual([]);
  });

  it('with no history only the stale check can fire', async () => {
    const out = await suggestTerms({ loaded: load(makeLexicon()), history: [], now: NOW });
    expect(out.map((s) => s.kind)).toEqual(['stale', 'stale']);
    expect(out.map((s) => s.canonical).sort()).toEqual(['Quokka', 'Zebrafish Labs']);
  });

  it('ignores malformed history entries', async () => {
    const bad = [{ at: 'x' }, { raw: 1, output: 'y' }, entry('   ')] as unknown as VoiceHistoryEntry[];
    const out = await suggestTerms({ loaded: load(makeLexicon()), history: bad, now: NOW });
    expect(out.every((s) => s.kind === 'stale')).toBe(true);
  });

  it('does not propose a lone capitalized word at a sentence start, but does mid-sentence', async () => {
    const start = [1, 2, 3].map(() => entry('Zorblax needs a review'));
    const mid = [1, 2, 3].map(() => entry('the Zorblax needs a review'));
    const a = await suggestTerms({ loaded: load(makeLexicon()), history: start, now: NOW });
    expect(find(a, 'term', 'Zorblax')).toBeUndefined();
    const b = await suggestTerms({ loaded: load(makeLexicon()), history: mid, now: NOW });
    expect(find(b, 'term', 'Zorblax')).toBeDefined();
  });

  it('does not propose something that sounds like an existing term as a new term', async () => {
    const history = [1, 2, 3].map(() => entry('deploy to Versell please'));
    const out = await suggestTerms({ loaded: load(makeLexicon()), history, now: NOW });
    expect(find(out, 'term', 'Versell')).toBeUndefined();
  });

  it('folds spellings the way the matcher does: the ASCII spelling of a ø/æ/ß name is that term, not a new one', async () => {
    const lexicon = makeLexicon([{ canonical: 'Bjørn Ødegaard', aliases: [], category: 'person', hits: 3, createdAt: OLD, scope: 'global' }]);
    const history = [1, 2, 3].map(() => entry('ask Bjorn Odegaard about it'));
    const out = await suggestTerms({ loaded: load(lexicon), history, now: NOW });
    expect(out.filter((s) => s.kind === 'term')).toEqual([]);
  });
});

describe('suggestTerms: harvest (cwd)', () => {
  let repo: string;
  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-suggest-repo-'));
    await fs.mkdir(path.join(repo, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(repo, 'src', 'widget.ts'),
      [
        'export class ZorbleWidget {}',
        'export function makeZorble(): ZorbleWidget { return new ZorbleWidget(); }',
        'const a: ZorbleWidget = makeZorble();',
        'const b: ZorbleWidget = makeZorble();',
        'const c: ZorbleWidget = makeZorble();',
        'const d: ZorbleWidget = makeZorble();',
        'export const all = [a, b, c, d];',
      ].join('\n'),
    );
    // A name only ever seen as a symbol in source is not harvested at all, so
    // the fixture has to name it the way a real project does: in the README.
    await fs.writeFile(
      path.join(repo, 'README.md'),
      ['# widgets', '', 'A tiny ZorbleWidget demo. Every ZorbleWidget is made by makeZorble.', ''].join('\n'),
    );
  });
  afterAll(async () => {
    await fs.rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('adds harvest candidates as term suggestions below the auto-apply line, with the harvester aliases', async () => {
    const out = await suggestTerms({ loaded: load(makeLexicon()), history: [], now: NOW, cwd: repo });
    const s = find(out, 'term', 'ZorbleWidget');
    expect(s).toBeDefined();
    expect(s?.count).toBeGreaterThanOrEqual(5);
    expect(s?.confidence).toBeLessThan(AUTO_APPLY_CONFIDENCE);
    expect(s?.reason).toMatch(/^seen \d+ times in .* \(harvest/);
    // Never "Zorble Widget": the harvester does not invent a word boundary a
    // name does not already have, because that alias is what rewrites prose.
    expect(s?.aliases).not.toContain('Zorble Widget');
    expect(s?.aliases?.every((a) => !a.includes(' '))).toBe(true);
    expect(s?.category).toBe('brand');
    expect(s?.evidence.every((e) => e.length <= 120)).toBe(true);
  });

  it('skips harvest candidates already in the lexicon', async () => {
    const lexicon = makeLexicon([{ canonical: 'ZorbleWidget', aliases: [], hits: 1, scope: 'global' }]);
    const out = await suggestTerms({ loaded: load(lexicon), history: [], now: NOW, cwd: repo });
    expect(find(out, 'term', 'ZorbleWidget')).toBeUndefined();
  });

  it('without cwd nothing is harvested', async () => {
    const out = await suggestTerms({ loaded: load(makeLexicon()), history: [], now: NOW });
    expect(find(out, 'term', 'ZorbleWidget')).toBeUndefined();
  });
});

describe('suggestTerms: performance', () => {
  it('builds an evidence snippet only while its bucket has room for one', async () => {
    // A garble left uncorrected on 400 distinct lines lands in one bucket
    // that keeps 5 snippets. Building all 400 (sanitize, split into code
    // points) was the single largest cost after matching, and it is what the
    // 100 ms budget below ran out on under full-suite load.
    const lexicon: Lexicon = { version: 1, terms: [{ canonical: 'Ashlr.AI', aliases: ['Ashler'], hits: 1, createdAt: OLD }] };
    const history: VoiceHistoryEntry[] = [];
    for (let i = 0; i < 400; i++) history.push(entry(`note ${i} for ashlur about the release`));
    snippets.count = 0;
    const out = await suggestTerms({ loaded: load(lexicon), history, now: NOW });
    const alias = out.find((s) => s.kind === 'alias' && s.alias === 'ashlur');
    expect(alias?.count).toBe(400);
    expect(alias?.evidence).toHaveLength(5);
    expect(snippets.count).toBeLessThan(50);
  });
  // The wall-clock bound ("1000 history lines and 200 terms in under 100 ms")
  // lives in tests/suggest-terms-perf.test.ts, which vitest.config.ts runs in
  // the serial `perf` project: a timing assertion here raced every other file
  // for the CPU and missed the bound under load without any regression.
});

// ---------------------------------------------------------------------------
// loadVoiceHistory
// ---------------------------------------------------------------------------

describe('loadVoiceHistory', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-suggest-history-'));
  });
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('reads <config dir>/voice/history.jsonl next to the global lexicon and skips malformed lines', async () => {
    const globalPath = path.join(dir, 'lexicon.yaml');
    const file = voiceHistoryPath(globalPath);
    expect(file).toBe(path.join(dir, 'voice', 'history.jsonl'));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      [
        JSON.stringify(entry('one', 'One')),
        'not json',
        JSON.stringify({ at: 'x', raw: 42, output: 'no' }),
        '',
        JSON.stringify({ at: 'y', raw: 'two', output: 'two' }),
      ].join('\n'),
    );
    const entries = await loadVoiceHistory(globalPath);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ raw: 'one', output: 'One', model: 'base.en', ms: { record: 1, transcribe: 2, normalize: 3 } });
    expect(entries[1]).toEqual({ at: 'y', raw: 'two', output: 'two' });
  });

  // Catches: the whole file was read into memory, however large it was.
  it('reads only the newest VOICE_HISTORY_READ_MAX_BYTES, dropping the line the bound cuts', async () => {
    const globalPath = path.join(dir, 'huge', 'lexicon.yaml');
    const file = voiceHistoryPath(globalPath);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const oldest = JSON.stringify({ at: 'a', raw: 'oldest', output: 'oldest' });
    const newest = JSON.stringify({ at: 'b', raw: 'newest', output: 'newest' });
    await fs.writeFile(file, `${oldest}\n${'x'.repeat(VOICE_HISTORY_READ_MAX_BYTES + 1024)}\n${newest}\n`);
    const entries = await loadVoiceHistory(globalPath);
    expect(entries.map((e) => e.raw)).toEqual(['newest']);
  });

  it('returns [] for a history path that is not a regular file (a FIFO would block the read)', async () => {
    const globalPath = path.join(dir, 'fifo', 'lexicon.yaml');
    const file = voiceHistoryPath(globalPath);
    await fs.mkdir(file, { recursive: true });
    expect(await loadVoiceHistory(globalPath)).toEqual([]);
  });

  const mkfifo = process.platform !== 'win32' && spawnSync('mkfifo', ['--help'], { stdio: 'ignore' }).error === undefined;
  it.skipIf(!mkfifo)('returns [] at once for a FIFO at the history path instead of blocking on it', async () => {
    const globalPath = path.join(dir, 'fifo2', 'lexicon.yaml');
    const file = voiceHistoryPath(globalPath);
    await fs.mkdir(path.dirname(file), { recursive: true });
    expect(spawnSync('mkfifo', [file]).status).toBe(0);
    expect(await loadVoiceHistory(globalPath)).toEqual([]);
  });

  it('returns [] when the file is missing', async () => {
    expect(await loadVoiceHistory(path.join(dir, 'nowhere', 'lexicon.yaml'))).toEqual([]);
  });

  it('keeps only the newest 1000 entries', async () => {
    const globalPath = path.join(dir, 'big', 'lexicon.yaml');
    const file = voiceHistoryPath(globalPath);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const lines: string[] = [];
    for (let i = 0; i < 1100; i++) lines.push(JSON.stringify({ at: 't', raw: `line ${i}`, output: `line ${i}` }));
    await fs.writeFile(file, `${lines.join('\n')}\n`);
    const entries = await loadVoiceHistory(globalPath);
    expect(entries).toHaveLength(1000);
    expect(entries[0].raw).toBe('line 100');
    expect(entries[999].raw).toBe('line 1099');
  });

  it('honours LEXICON_PATH when no path is given', async () => {
    const globalPath = path.join(dir, 'env', 'lexicon.yaml');
    const file = voiceHistoryPath(globalPath);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `${JSON.stringify(entry('via env'))}\n`);
    const saved = process.env.LEXICON_PATH;
    process.env.LEXICON_PATH = globalPath;
    try {
      expect((await loadVoiceHistory()).map((e) => e.raw)).toEqual(['via env']);
    } finally {
      if (saved === undefined) delete process.env.LEXICON_PATH;
      else process.env.LEXICON_PATH = saved;
    }
  });
});

// ---------------------------------------------------------------------------
// runSuggest (CLI) against mocked collaborators
// ---------------------------------------------------------------------------


/**
 * A deliberately more forgiving prompter than the shared `scripted`: running
 * out of answers returns the default instead of throwing, and `choose` always
 * takes the first option. These suites drive `--apply` loops whose prompt count
 * depends on the suggestions, so they cannot script an exact sequence.
 */
function lenientPrompter(answers: string[]): Prompter & { asked: string[]; closed: boolean } {
  const queue = [...answers];
  const fake = {
    asked: [] as string[],
    closed: false,
    async ask(question: string, opts?: { default?: string }): Promise<string> {
      fake.asked.push(question);
      if (queue.length === 0) throw new Error(`no scripted answer for: ${question}`);
      const a = queue.shift() as string;
      return a === '' && opts?.default !== undefined ? opts.default : a;
    },
    async confirm(question: string, def = false): Promise<boolean> {
      fake.asked.push(question);
      const a = (queue.shift() ?? '').toLowerCase();
      return a === '' ? def : a.startsWith('y');
    },
    async choose<T>(_question: string, choices: PromptChoice<T>[]): Promise<T[]> {
      return [choices[0].value];
    },
    close(): void {
      fake.closed = true;
    },
  };
  return fake;
}

const FIXED: TermSuggestion[] = [
  { kind: 'alias', canonical: 'Vercel', alias: 'versal', reason: 'the matcher would guess this as Vercel (3 times in history); make it an exact alias', confidence: 0.9, evidence: ['deploy to versal'], count: 3 },
  { kind: 'term', canonical: 'Siobhan Reilly', reason: 'capitalized name seen 5 times in transcripts and not in the lexicon', confidence: 0.85, evidence: ['talk to Siobhan Reilly'], count: 5, aliases: ['Siobhan Reilli'] },
  { kind: 'alias', canonical: 'Ashlr.AI', alias: 'ashlur', reason: '"ashlur" was left uncorrected 2 times and sounds like Ashlr.AI', confidence: 0.78, evidence: ['ping \x1b[31mashlur'], count: 2 },
  { kind: 'never', canonical: 'Locus', alias: 'lacks', reason: 'ordinary word rewritten by guess 1 time under earlier rules', confidence: 0.55, evidence: ['the process lacks locks'], count: 1 },
  { kind: 'stale', canonical: 'Zebrafish Labs', reason: 'never matched in 90 days', confidence: 0.3, evidence: [], count: 0 },
];

interface MockStore {
  deps: SuggestDeps;
  added: Array<{ term: Term; scope: string | undefined }>;
  /** One entry per addTerms call (one read and one write of a lexicon file): the canonicals it added. */
  writes: string[][];
  removed: Array<{ canonical: string; scope: string | undefined }>;
  inputs: SuggestInput[];
}

function mockStore(suggestions: TermSuggestion[] = FIXED, lexicon = makeLexicon()): MockStore {
  const store: MockStore = { added: [], writes: [], removed: [], inputs: [], deps: {} };
  const loaded = load(lexicon, '/tmp/mock/lexicon.yaml');
  store.deps = {
    loadLexicon: async () => loaded,
    suggest: async (input) => {
      store.inputs.push(input);
      return suggestions;
    },
    addTerms: async (terms, opts) => {
      store.writes.push(terms.map((t) => t.canonical));
      for (const term of terms) store.added.push({ term, scope: opts?.scope });
      const results = terms.map((term) => ({ term: { ...term, scope: opts?.scope ?? 'global' }, created: term.canonical === 'Siobhan Reilly' }));
      return { file: loaded.global, results };
    },
    removeTerm: async (canonical, opts) => {
      store.removed.push({ canonical, scope: opts?.scope });
      return true;
    },
    now: NOW,
  };
  return store;
}

describe('runSuggest', () => {
  // Catches: `suggest --json --apply --yes` refused on stderr only; stdout was empty.
  it('--json prints { ok: false, error } when it refuses', async () => {
    const store = mockStore();
    const io = makeIO();
    expect(await runSuggest({ json: true, apply: true, yes: true }, io, store.deps)).toBe(1);
    expect(JSON.parse(io.out)).toEqual({
      ok: false,
      error: '--apply and --yes are mutually exclusive',
      nextStep: 'pass --apply to choose one by one, or --yes to apply those at or above 0.80',
    });
  });

  // Catches: `suggest --json --apply` printed the bare suggestion array, exit 0, and applied nothing.
  it('--json --apply is refused with a document naming --yes --json, and asks nothing', async () => {
    const store = mockStore();
    const io = makeIO();
    const prompter = lenientPrompter(['y', 'y', 'y', 'y', 'y']);
    expect(await runSuggest({ json: true, apply: true }, io, { ...store.deps, prompter })).toBe(1);
    expect(JSON.parse(io.out)).toEqual({
      ok: false,
      error: '--apply asks about each suggestion and cannot be combined with --json',
      nextStep: 'pass --yes --json to apply those at or above 0.80 without asking, or drop --json',
    });
    expect(prompter.asked).toEqual([]);
    expect(store.added).toEqual([]);
    expect(store.removed).toEqual([]);
  });

  // Catches: `suggest --json --yes` printed the bare suggestion array and wrote nothing.
  it('--json --yes applies those at or above 0.80 and prints one document naming each write and its file', async () => {
    const store = mockStore();
    const io = makeIO();
    expect(await runSuggest({ json: true, yes: true }, io, store.deps)).toBe(0);
    expect(store.added.map((a) => a.term.canonical)).toEqual(['Vercel', 'Siobhan Reilly']);
    expect(store.removed).toEqual([]);
    expect(JSON.parse(io.out)).toEqual({
      ok: true,
      threshold: 0.8,
      applied: [
        { kind: 'alias', canonical: 'Vercel', alias: 'versal', scope: 'global', action: 'merged', path: '/tmp/mock/lexicon.yaml' },
        { kind: 'term', canonical: 'Siobhan Reilly', scope: 'global', action: 'added', path: '/tmp/mock/lexicon.yaml' },
      ],
      skipped: FIXED.slice(2),
    });

    // A refused write stops the run: still one document, with what was written before it.
    const refused = mockStore();
    const real = refused.deps.addTerms;
    refused.deps.addTerms = async (terms, opts) => {
      if (terms.some((t) => t.canonical === 'Siobhan Reilly')) throw new ProjectTrustError('/tmp/proj/.lexicon.yaml', 'untrusted');
      return (real as NonNullable<typeof real>)(terms, opts);
    };
    const io2 = makeIO();
    expect(await runSuggest({ json: true, yes: true, project: true }, io2, refused.deps)).toBe(1);
    const doc = JSON.parse(io2.out) as { ok: boolean; error: string; nextStep: string; applied: Array<{ canonical: string }> };
    expect(doc.ok).toBe(false);
    expect(doc.error).toContain('/tmp/proj/.lexicon.yaml is untrusted');
    expect(doc.nextStep).toContain('lexicon trust');
    expect(doc.applied.map((a) => a.canonical)).toEqual(['Vercel']);
    expect(io2.err).toContain('lexicon: project lexicon at /tmp/proj/.lexicon.yaml is untrusted');
  });

  it('prints a table by default, sanitized, with the kind/canonical/alias/count/confidence/reason columns', async () => {
    const store = mockStore();
    const io = makeIO();
    expect(await runSuggest({}, io, store.deps)).toBe(0);
    const lines = io.out.split('\n');
    expect(lines[0]).toMatch(/^kind\s+canonical\s+alias\s+count\s+confidence\s+reason$/);
    expect(lines[2]).toMatch(/^alias\s+Vercel\s+versal\s+3\s+0\.90\s+the matcher would guess this as Vercel \(3 times in history\); make it an exact alias$/);
    expect(io.out).toContain('stale  Zebrafish Labs');
    expect(io.out).toContain('5 suggestions.');
    expect(io.out).not.toContain('\x1b');
    expect(store.added).toEqual([]);
    expect(store.removed).toEqual([]);
    // No --cwd: nothing is harvested, the history comes from the store's global path.
    expect(store.inputs[0].cwd).toBeUndefined();
    expect(store.inputs[0].loaded.global.path).toBe('/tmp/mock/lexicon.yaml');
    expect(store.inputs[0].now).toBe(NOW);
  });

  it('--json prints the suggestions as JSON and applies nothing', async () => {
    const store = mockStore();
    const io = makeIO();
    expect(await runSuggest({ json: true }, io, store.deps)).toBe(0);
    expect(JSON.parse(io.out)).toEqual(FIXED);
    expect(store.added).toEqual([]);
  });

  it('--limit and --cwd reach the engine (an explicit cwd turns the harvest on)', async () => {
    const store = mockStore();
    const io = makeIO();
    const cwd = path.join(os.tmpdir(), 'lexicon-suggest-cwd');
    expect(await runSuggest({ json: true, limit: 7, cwd }, io, store.deps)).toBe(0);
    expect(store.inputs[0].limit).toBe(7);
    expect(store.inputs[0].cwd).toBe(path.resolve(cwd));
  });

  it('--harvest without a directory harvests the cwd; with one, that directory', async () => {
    const store = mockStore();
    expect(await runSuggest({ json: true, harvest: true }, makeIO(), store.deps)).toBe(0);
    expect(store.inputs[0].cwd).toBe(process.cwd());
    expect(await runSuggest({ json: true, harvest: '/tmp/other-repo' }, makeIO(), store.deps)).toBe(0);
    expect(store.inputs[1].cwd).toBe(path.resolve('/tmp/other-repo'));
  });

  // Catches: a new term's aliases were joined and then cut at the
  // 200-character display cap, so with several long aliases the last ones
  // shown were cut mid-alias with an ellipsis or not shown at all.
  it('shows every alias of a new term whole, each one sanitized on its own', async () => {
    const aliases = Array.from({ length: 6 }, (_, i) => `Siobhan Reilly Of The Long Dictated Spelling ${i}`);
    const store = mockStore([{ ...FIXED[1], aliases: [...aliases, 'Reilli\x1b[31m'] }]);
    const io = makeIO();
    expect(await runSuggest({ yes: true }, io, store.deps)).toBe(0);
    for (const a of aliases) expect(io.out).toContain(a);
    expect(io.out).toContain(', Reilli)');
    expect(io.out).not.toContain('\x1b');
    expect(io.out).not.toContain('\u2026');
  });

  it('--yes applies every suggestion at or above 0.80 through the store and never removes a term', async () => {
    const store = mockStore();
    const io = makeIO();
    expect(await runSuggest({ yes: true }, io, store.deps)).toBe(0);
    expect(store.added.map((a) => [a.term.canonical, a.term.aliases, a.scope])).toEqual([
      ['Vercel', ['versal'], 'global'],
      ['Siobhan Reilly', ['Siobhan Reilli'], 'global'],
    ]);
    expect(store.added[1].term.source).toBe('learned');
    expect(store.removed).toEqual([]);
    expect(io.out).toContain('alias versal -> Vercel in /tmp/mock/lexicon.yaml');
    expect(io.out).toContain('added Siobhan Reilly');
    expect(io.out).toContain('applied 2 suggestions, skipped 3 below 0.80');
  });

  // Catches: --yes, --yes --json and the --apply "all" sweep wrote the lexicon once per suggestion.
  it('applies consecutive adds to one file in one write, with the same output, and splits runs at a file change or a removal', async () => {
    const store = mockStore();
    const io = makeIO();
    expect(await runSuggest({ yes: true }, io, store.deps)).toBe(0);
    expect(store.writes).toEqual([['Vercel', 'Siobhan Reilly']]);
    // Each suggestion's line and its report, in order, as one write each printed them.
    const lines = io.out.split('\n');
    expect(lines[0]).toMatch(/^add alias versal to Vercel {2}0\.90, seen 3x$/);
    expect(lines[1]).toBe('  alias versal -> Vercel in /tmp/mock/lexicon.yaml');
    expect(lines[2]).toMatch(/^new term Siobhan Reilly .*0\.85, seen 5x$/);
    expect(lines[3]).toBe('  added Siobhan Reilly in /tmp/mock/lexicon.yaml');
    expect(lines[4]).toBe('applied 2 suggestions, skipped 3 below 0.80 (run `lexicon suggest --apply` to review them)');

    const json = mockStore();
    expect(await runSuggest({ json: true, yes: true }, makeIO(), json.deps)).toBe(0);
    expect(json.writes).toEqual([['Vercel', 'Siobhan Reilly']]);

    // --project: Vercel stays in its own (global) file, Siobhan goes to the project one: two runs, in order.
    const split = mockStore();
    expect(await runSuggest({ yes: true, project: true }, makeIO(), split.deps)).toBe(0);
    expect(split.writes).toEqual([['Vercel'], ['Siobhan Reilly']]);
    expect(split.added.map((a) => a.scope)).toEqual(['global', 'project']);

    // --apply: y writes one; a sweeps ashlur and the never in one write, then the stale removal is still asked.
    const walk = mockStore();
    const wio = makeIO();
    const prompter = lenientPrompter(['y', 'n', 'a', 'y']);
    expect(await runSuggest({ apply: true }, wio, { ...walk.deps, prompter })).toBe(0);
    expect(walk.writes).toEqual([['Vercel'], ['Ashlr.AI', 'Locus']]);
    expect(walk.removed).toEqual([{ canonical: 'Zebrafish Labs', scope: 'global' }]);
    expect(prompter.asked).toHaveLength(4);
    const out = wio.out;
    const order = ['[3/5]', 'alias ashlur -> Ashlr.AI', '[4/5]', 'never lacks for Locus', '[5/5]', 'removed Zebrafish Labs', 'applied 4 suggestions, skipped 1'];
    const at = order.map((needle) => out.indexOf(needle));
    expect(at.every((n) => n >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(out).toContain('never lacks for Locus in /tmp/mock/lexicon.yaml\n\n');
  });

  it('--yes --project writes new terms to the project lexicon and aliases to the term\'s own file', async () => {
    const lexicon = makeLexicon();
    lexicon.terms[1].scope = 'project';
    const store = mockStore(FIXED, lexicon);
    expect(await runSuggest({ yes: true, project: true }, makeIO(), store.deps)).toBe(0);
    expect(store.added.map((a) => [a.term.canonical, a.scope])).toEqual([
      ['Vercel', 'project'],
      ['Siobhan Reilly', 'project'],
    ]);
  });

  // Catches: scopeFor matched canonicals by trim and lowercase only, so a suggestion naming a project term in another
  // Unicode form (Cafe plus U+0301 for Café, as MCP apply_suggestion and the store already treat as one term) went to the global file.
  it('--yes writes an alias to the project term it names in any Unicode form', async () => {
    const lexicon = makeLexicon([{ canonical: 'Caf\u00e9', aliases: [], hits: 0, createdAt: OLD, scope: 'project' }]);
    const nfd: TermSuggestion = { kind: 'alias', canonical: 'Cafe\u0301', alias: 'kafay', reason: 'r', confidence: 0.9, evidence: [], count: 3 };
    const store = mockStore([nfd], lexicon);
    expect(await runSuggest({ yes: true }, makeIO(), store.deps)).toBe(0);
    expect(store.added.map((a) => a.scope)).toEqual(['project']);
  });

  // Catches: `suggest --project --json` named the global file as `scope` and
  // `path` of every new-term suggestion, though applying it with --project
  // writes the project lexicon.
  it('--project --json names the project lexicon as the file a new term goes to', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-suggest-project-'));
    try {
      await fs.mkdir(path.join(repo, '.git'));
      const targeted = FIXED.map((f) => ({ ...f, scope: 'global' as const, path: '/tmp/mock/lexicon.yaml' }));
      const io = makeIO();
      expect(await runSuggest({ json: true, project: true, cwd: repo }, io, mockStore(targeted).deps)).toBe(0);
      const out = JSON.parse(io.out) as TermSuggestion[];
      expect(out.map((o) => [o.kind, o.canonical, o.scope, o.path])).toEqual([
        ['alias', 'Vercel', 'global', '/tmp/mock/lexicon.yaml'],
        ['term', 'Siobhan Reilly', 'project', path.join(repo, '.lexicon.yaml')],
        ['alias', 'Ashlr.AI', 'global', '/tmp/mock/lexicon.yaml'],
        ['never', 'Locus', 'global', '/tmp/mock/lexicon.yaml'],
        ['stale', 'Zebrafish Labs', 'global', '/tmp/mock/lexicon.yaml'],
      ]);
      const plain = makeIO();
      await runSuggest({ json: true, cwd: repo }, plain, mockStore(targeted).deps);
      expect((JSON.parse(plain.out) as TermSuggestion[])[1]).toMatchObject({ scope: 'global', path: '/tmp/mock/lexicon.yaml' });
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  it('--apply walks the suggestions with y/n/a/q and applies each kind through the right store call', async () => {
    const store = mockStore();
    const io = makeIO();
    // versal: y, Siobhan: n, ashlur: a (applies it and the never), stale: asked separately -> y
    const prompter = lenientPrompter(['y', 'n', 'a', 'y']);
    expect(await runSuggest({ apply: true }, io, { ...store.deps, prompter })).toBe(0);
    expect(store.added.map((a) => [a.term.canonical, a.term.aliases, a.term.never])).toEqual([
      ['Vercel', ['versal'], undefined],
      ['Ashlr.AI', ['ashlur'], undefined],
      ['Locus', [], ['lacks']],
    ]);
    expect(store.removed).toEqual([{ canonical: 'Zebrafish Labs', scope: 'global' }]);
    expect(prompter.asked).toHaveLength(4);
    expect(io.out).toContain('[1/5]');
    expect(io.out).toContain('never lacks for Locus');
    expect(io.out).toContain('removed Zebrafish Labs');
    expect(io.out).toContain('applied 4 suggestions, skipped 1');
    expect(io.out).not.toContain('\x1b[31m');
    // A prompter passed in is the caller's to close.
    expect(prompter.closed).toBe(false);
  });

  // Catches: an answer that is not a key re-asked `apply? [y/n/a/q]` with no
  // word on what the keys do.
  it('--apply reprints the keys when an answer is not one of them', async () => {
    const store = mockStore();
    const io = makeIO();
    const prompter = lenientPrompter(['?', 'x', 'q']);
    expect(await runSuggest({ apply: true }, io, { ...store.deps, prompter })).toBe(0);
    expect(prompter.asked).toHaveLength(3);
    expect(io.out.split('[y]es  [n]o  [a]ll remaining  [q]uit  (Enter = y)')).toHaveLength(3);
    expect(store.added).toEqual([]);
  });

  // Catches: the stale removal dropped the project copy, printed "removed" and left the global copy correcting.
  it('--apply on a stale term with a project and a global copy removes the project one and names the global one', async () => {
    const globalLexicon = makeLexicon();
    const projectLexicon: Lexicon = { version: 1, terms: [{ canonical: 'Zebrafish Labs', aliases: [], hits: 0, createdAt: OLD, scope: 'project' }] };
    const store = mockStore([FIXED[4]]);
    const loaded: LoadedLexicon = {
      merged: { version: 1, terms: [...globalLexicon.terms.filter((t) => t.canonical !== 'Zebrafish Labs'), projectLexicon.terms[0]] },
      global: { path: '/tmp/mock/lexicon.yaml', scope: 'global', lexicon: globalLexicon, exists: true },
      project: { path: '/tmp/proj/.lexicon.yaml', scope: 'project', lexicon: projectLexicon, exists: true },
    };
    store.deps.loadLexicon = async () => loaded;
    const io = makeIO();
    expect(await runSuggest({ apply: true }, io, { ...store.deps, prompter: lenientPrompter(['y']) })).toBe(0);
    expect(store.removed).toEqual([{ canonical: 'Zebrafish Labs', scope: 'project' }]);
    expect(io.out).toContain('removed Zebrafish Labs from /tmp/proj/.lexicon.yaml');
    expect(io.out).toContain('warn: Zebrafish Labs is still in the global lexicon (/tmp/mock/lexicon.yaml)');
    expect(io.out).toContain("to remove that copy too: lexicon remove 'Zebrafish Labs'");

    // One copy only: no warning.
    const single = mockStore([FIXED[4]]);
    const io2 = makeIO();
    expect(await runSuggest({ apply: true }, io2, { ...single.deps, prompter: lenientPrompter(['y']) })).toBe(0);
    expect(io2.out).toContain('removed Zebrafish Labs from /tmp/mock/lexicon.yaml');
    expect(io2.out).not.toContain('still in');
  });

  it('--apply: q stops, Enter keeps a term (default n for stale) and applies the rest (default y)', async () => {
    const store = mockStore();
    const io = makeIO();
    const prompter = lenientPrompter(['', 'q']);
    expect(await runSuggest({ apply: true }, io, { ...store.deps, prompter })).toBe(0);
    expect(store.added.map((a) => a.term.canonical)).toEqual(['Vercel']);
    expect(io.out).toContain('applied 1 suggestion, skipped 4');

    const store2 = mockStore([FIXED[4]]);
    const io2 = makeIO();
    expect(await runSuggest({ apply: true }, io2, { ...store2.deps, prompter: lenientPrompter(['']) })).toBe(0);
    expect(store2.removed).toEqual([]);
    expect(io2.out).toContain('applied 0 suggestions, skipped 1');
  });

  it('--apply without a terminal or a prompter fails with a hint; --apply and --yes are exclusive', async () => {
    const store = mockStore();
    const io = makeIO();
    expect(await runSuggest({ apply: true }, io, store.deps)).toBe(1);
    expect(io.err).toContain('needs a terminal');
    expect(io.err).toContain('--yes');
    const io2 = makeIO();
    expect(await runSuggest({ apply: true, yes: true }, io2, store.deps)).toBe(1);
    expect(io2.err).toContain('mutually exclusive');
  });

  it('prints a note and returns 0 when there is nothing to suggest', async () => {
    const store = mockStore([]);
    const io = makeIO();
    expect(await runSuggest({}, io, store.deps)).toBe(0);
    expect(io.out).toContain('no suggestions');
    const io2 = makeIO();
    expect(await runSuggest({ json: true }, io2, store.deps)).toBe(0);
    expect(JSON.parse(io2.out)).toEqual([]);
    // Catches: after --harvest it still said to run --harvest.
    const io3 = makeIO();
    expect(await runSuggest({ harvest: true }, io3, store.deps)).toBe(0);
    expect(io3.out).toContain('hold nothing the lexicon does not already have');
    expect(io3.out).not.toContain('--harvest');
  });

  it('reports a store error and returns 1; an untrusted project write stops the run', async () => {
    const store = mockStore();
    store.deps.loadLexicon = async () => {
      throw new Error('bad yaml \x1b[2J');
    };
    const io = makeIO();
    expect(await runSuggest({}, io, store.deps)).toBe(1);
    expect(io.err).toBe(`lexicon: bad yaml \nlexicon: ${UNEXPECTED_ERROR_NEXT_STEP}\n`);

    const store2 = mockStore();
    store2.deps.addTerms = async () => {
      throw new ProjectTrustError('/tmp/proj/.lexicon.yaml', 'untrusted');
    };
    const io2 = makeIO();
    expect(await runSuggest({ yes: true }, io2, store2.deps)).toBe(1);
    expect(io2.err).toContain('/tmp/proj/.lexicon.yaml');
  });

  it('warns about a skipped untrusted project lexicon on stderr', async () => {
    const store = mockStore();
    const loaded = load(makeLexicon(), '/tmp/mock/lexicon.yaml');
    store.deps.loadLexicon = async () => ({
      ...loaded,
      projectTrust: 'untrusted',
      skippedProject: { path: '/tmp/proj/.lexicon.yaml', scope: 'project', lexicon: { version: 1, terms: [] }, exists: true },
    });
    const io = makeIO();
    expect(await runSuggest({ json: true }, io, store.deps)).toBe(0);
    expect(io.err).toContain('untrusted project lexicon skipped: /tmp/proj/.lexicon.yaml');
  });
});

describe('constants', () => {
  it('exposes the thresholds other surfaces code against', () => {
    expect(AUTO_APPLY_CONFIDENCE).toBe(0.8);
    expect(STALE_AFTER_DAYS).toBe(30);
  });
});

// ---------------------------------------------------------------------------
// phonetic: a pronunciation hint for a term the matcher keeps guessing at
// ---------------------------------------------------------------------------

describe('suggestTerms: phonetic hints', () => {
  const base = (extra: Partial<Term> = {}): Lexicon => ({
    version: 1,
    terms: [{ canonical: 'Vercel', aliases: [], hits: 2, createdAt: OLD, scope: 'global', ...extra }],
  });
  // Two different mishearings, both reached only by the matcher's guess.
  const twoGarbles = (): VoiceHistoryEntry[] => [
    entry('deploy to versal', 'deploy to Vercel'),
    entry('deploy to versal now', 'deploy to Vercel now'),
    entry('deploy to vursel', 'deploy to Vercel'),
    entry('ship it to vursel today', 'ship it to Vercel today'),
  ];

  it('proposes a syllable hint when several distinct garbles reach a term by guess', async () => {
    const out = await suggestTerms({ loaded: load(base()), history: twoGarbles(), now: NOW });
    const s = find(out, 'phonetic', 'Vercel');
    expect(s?.phonetic).toBe('VER-cel');
    expect(s?.count).toBe(4);
    expect(s?.confidence).toBeLessThan(AUTO_APPLY_CONFIDENCE);
    expect(s?.reason).toContain('2 different mishearings');
  });

  it('never proposes one for a term that matches by exact alias', async () => {
    const lexicon = base({ aliases: ['versal', 'vursel'] });
    const out = await suggestTerms({ loaded: load(lexicon), history: twoGarbles(), now: NOW });
    expect(find(out, 'phonetic', 'Vercel')).toBeUndefined();
  });

  it('needs two distinct garbles: one garble repeated is only an alias promotion', async () => {
    const history = [1, 2, 3].map((n) => entry(`deploy to versal ${n}`, `deploy to Vercel ${n}`));
    const out = await suggestTerms({ loaded: load(base()), history, now: NOW });
    expect(find(out, 'phonetic', 'Vercel')).toBeUndefined();
    expect(find(out, 'alias', 'Vercel', 'versal')).toBeDefined();
  });

  it('leaves a hint the user wrote alone', async () => {
    const out = await suggestTerms({ loaded: load(base({ phonetic: 'ver-SELL' })), history: twoGarbles(), now: NOW });
    expect(find(out, 'phonetic', 'Vercel')).toBeUndefined();
  });

  it('derives hints from the spelling only, and gives none when not defensible', async () => {
    const { syllableHint } = await import('../src/core/suggestTerms.js');
    expect(syllableHint('Kubernetes')).toBe('KU-ber-ne-tes');
    expect(syllableHint('Supabase')).toBe('SU-pa-base');
    expect(syllableHint('Vercel')).toBe('VER-cel');
    expect(syllableHint('Ashlr.AI')).toBeUndefined(); // punctuation
    expect(syllableHint('Ashlr')).toBeUndefined(); // no defensible split
    expect(syllableHint('Postgres')).toBeUndefined(); // four-consonant run
    expect(syllableHint('Locus')).toBe('LO-cus');
    expect(syllableHint('Quark')).toBeUndefined(); // one syllable: nothing to say
  });

  it('`suggest --yes` never applies a hint (it stays under AUTO_APPLY_CONFIDENCE)', async () => {
    const out = await suggestTerms({ loaded: load(base()), history: twoGarbles(), now: NOW });
    const auto = out.filter((s) => s.confidence >= AUTO_APPLY_CONFIDENCE);
    expect(auto.some((s) => s.kind === 'phonetic')).toBe(false);
  });
});

describe('runSuggest: phonetic', () => {
  it('--apply writes the hint as the term phonetic, with no aliases', async () => {
    const hint: TermSuggestion = { kind: 'phonetic', canonical: 'Vercel', phonetic: 'VER-cel', reason: '2 different mishearings reached Vercel only by guess (4 times)', confidence: 0.6, evidence: ['deploy to versal'], count: 4 };
    const store = mockStore([hint]);
    const io = makeIO();
    expect(await runSuggest({ apply: true }, io, { ...store.deps, prompter: lenientPrompter(['y']) })).toBe(0);
    expect(store.added).toHaveLength(1);
    expect(store.added[0].term).toMatchObject({ canonical: 'Vercel', aliases: [], phonetic: 'VER-cel' });
    expect(io.out).toContain('pronounce');
  });
});

describe('runSuggest --apply: phonetic hints through the real store', () => {
  const hint = (phonetic = 'VER-cel'): TermSuggestion => ({
    kind: 'phonetic',
    canonical: 'Vercel',
    phonetic,
    reason: '2 different mishearings reached Vercel only by guess (4 times)',
    confidence: 0.6,
    evidence: [],
    count: 4,
  });

  async function setup(yaml: string): Promise<{ dir: string; file: string }> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-phonetic-apply-'));
    const file = path.join(dir, 'lexicon.yaml');
    await fs.writeFile(file, yaml, 'utf8');
    return { dir, file };
  }

  it('writes an accepted hint into the lexicon file', async () => {
    const { dir, file } = await setup('version: 1\nterms:\n  - canonical: Vercel\n    aliases: []\n');
    const io = makeIO();
    const code = await runSuggest({ apply: true, globalPath: file, cwd: dir }, io, { suggest: async () => [hint()], prompter: lenientPrompter(['y']), now: NOW });
    expect(code).toBe(0);
    const text = await fs.readFile(file, 'utf8');
    expect(text).toMatch(/phonetic: VER-cel/);
    expect(io.out).toContain('phonetic VER-cel for Vercel');
  });

  it('keeps a hint already present and says so; applying the same hint twice writes it once', async () => {
    const { dir, file } = await setup('version: 1\nterms:\n  - canonical: Vercel\n    aliases: []\n    phonetic: ver-SELL\n');
    const io = makeIO();
    expect(await runSuggest({ apply: true, globalPath: file, cwd: dir }, io, { suggest: async () => [hint()], prompter: lenientPrompter(['y']), now: NOW })).toBe(0);
    expect(await fs.readFile(file, 'utf8')).toMatch(/phonetic: ver-SELL/);
    expect(await fs.readFile(file, 'utf8')).not.toMatch(/VER-cel/);
    expect(io.out).toContain('kept the existing hint ver-SELL');

    const fresh = await setup('version: 1\nterms:\n  - canonical: Vercel\n    aliases: []\n');
    for (let i = 0; i < 2; i++) {
      await runSuggest({ apply: true, globalPath: fresh.file, cwd: fresh.dir }, makeIO(), { suggest: async () => [hint()], prompter: lenientPrompter(['y']), now: NOW });
    }
    const text = await fs.readFile(fresh.file, 'utf8');
    expect(text.match(/phonetic:/g)).toHaveLength(1);
  });

  it('a refused write leaves the file untouched and fails the run', async () => {
    const { dir, file } = await setup('version: 1\nterms:\n  - canonical: Vercel\n    aliases: []\n');
    const before = await fs.readFile(file, 'utf8');
    const io = makeIO();
    const code = await runSuggest({ apply: true, globalPath: file, cwd: dir }, io, {
      suggest: async () => [hint()],
      prompter: lenientPrompter(['y']),
      addTerms: async () => {
        throw new ProjectTrustError(file, 'untrusted');
      },
      now: NOW,
    });
    expect(code).toBe(1);
    expect(await fs.readFile(file, 'utf8')).toBe(before);
    expect(io.err).toContain('untrusted');
  });
});

describe('lexicon suggest lists pending captures first', () => {
  const entry = (id: string, heard: string, meant: string, source: string, lastSeen: string) => ({
    id, heard, meant, source, count: 2, firstSeen: '2026-10-01T00:00:00.000Z', lastSeen,
  });

  it('prints the pending queue before the suggestions, newest first, labeled with its source', async () => {
    const store = mockStore();
    const io = makeIO();
    const listPending = async () => ({
      file: '/tmp/x/pending-aliases.yaml',
      entries: [entry('aaaa1111', 'ashler', 'Ashlr', 'prompt-hook', '2026-10-02T00:00:00.000Z'), entry('bbbb2222', 'versal', 'Vercel', 'mcp', '2026-10-05T00:00:00.000Z')],
    });
    expect(await runSuggest({}, io, { ...store.deps, listPending })).toBe(0);
    const out = io.out;
    expect(out.indexOf('pending corrections')).toBeGreaterThanOrEqual(0);
    expect(out.indexOf('pending corrections')).toBeLessThan(out.indexOf('kind'));
    expect(out.indexOf('bbbb2222')).toBeLessThan(out.indexOf('aaaa1111'));
    expect(out).toContain('from prompt-hook, seen 2x');
    expect(out).toContain('lexicon pending accept <id>');
    expect(store.added).toEqual([]);
  });

  it('keeps --json an array and does not read the queue', async () => {
    const store = mockStore();
    const io = makeIO();
    let read = 0;
    const listPending = async () => { read += 1; return { file: 'f', entries: [] }; };
    expect(await runSuggest({ json: true }, io, { ...store.deps, listPending })).toBe(0);
    expect(Array.isArray(JSON.parse(io.out))).toBe(true);
    expect(read).toBe(0);
  });

  it('prints nothing extra for an empty queue and warns, without failing, when it cannot be read', async () => {
    const store = mockStore();
    const io = makeIO();
    expect(await runSuggest({}, io, { ...store.deps, listPending: async () => ({ file: 'f', entries: [] }) })).toBe(0);
    expect(io.out).not.toContain('pending corrections');
    const io2 = makeIO();
    expect(await runSuggest({}, io2, { ...store.deps, listPending: async () => { throw new Error('boom'); } })).toBe(0);
    expect(io2.err).toContain('could not read the pending queue: boom');
    expect(io2.out).toContain('kind');
  });
});
