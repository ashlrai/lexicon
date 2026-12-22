import { describe, expect, it } from 'vitest';
import { diffSummary, normalize } from '../src/core/normalize.js';
import type { Lexicon } from '../src/core/types.js';

const LEX: Lexicon = {
  version: 1,
  terms: [
    { canonical: 'Ashlr.AI', aliases: ['Ashler', 'Ashlar', 'Ashler AI'] },
    { canonical: 'Kubernetes', aliases: [] },
    { canonical: 'SaaS', aliases: [] },
  ],
};

describe('normalize', () => {
  it('uses supplied local context for gated terms without matching across fields', () => {
    const lex: Lexicon = { version: 1, terms: [{ canonical: 'locus', aliases: ['Lucas'], context: ['phantom', 'com.example'] }] };
    expect(normalize('ask Lucas', lex).output).toBe('ask Lucas');
    expect(normalize('ask Lucas', lex, { context: { recentText: 'Working on phantom' } }).output).toBe('ask locus');
    expect(normalize('ask Lucas', lex, { context: { bundleId: 'com.example' } }).output).toBe('ask locus');
    expect(normalize('ask Lucas', lex, { context: { recentText: 'com', bundleId: 'example' } }).output).toBe('ask Lucas');
  });
  it('rewrites aliases and reports changed', () => {
    const r = normalize('Ashler builds SaaS on Ashler AI.', LEX);
    expect(r.output).toBe('Ashlr.AI builds SaaS on Ashlr.AI.');
    expect(r.changed).toBe(true);
    expect(r.input).toBe('Ashler builds SaaS on Ashler AI.');
    expect(r.replacements).toHaveLength(2);
  });

  // Catches: a combining mark ended the token, so `Cafe` plus U+0301 (how
  // macOS file names and some keyboards write the accent) matched the alias
  // `cafe` on its first four letters and came out with a second accent.
  describe('text with decomposed accents (NFD)', () => {
    const lex: Lexicon = {
      version: 1,
      terms: [
        { canonical: 'Caf\u00e9', aliases: ['cafe'] },
        { canonical: 'Zo\u00eb', aliases: ['zoe'] },
        { canonical: 'R\u00e9sum\u00e9 Builder', aliases: ['resume builder'] },
      ],
    };

    it.each([
      ['the Cafe\u0301 is open', 'the Caf\u00e9 is open'],
      ["Zoe\u0308's PR", "Zo\u00eb's PR"],
      ['open re\u0301sume\u0301 builder now', 'open R\u00e9sum\u00e9 Builder now'],
    ])('writes the canonical once for %j, never a second accent', (text, output) => {
      const r = normalize(text, lex);
      expect(r.output).toBe(output);
      expect(r.output.normalize('NFC')).toBe(r.output);
    });

    it('reads a decomposed word as one word, so a longer one is not rewritten from its first letters', () => {
      for (const text of ['Cafe\u0301s', 'e\u0301cafe', 'zoe\u0308trope']) expect(normalize(text, lex).output).toBe(text);
    });

    it('leaves the precomposed canonical and the plain alias as they were', () => {
      expect(normalize('the Caf\u00e9 is open', lex).changed).toBe(false);
      expect(normalize('the cafe is open', lex).output).toBe('the Caf\u00e9 is open');
    });
  });

  it('returns the input untouched when nothing matches', () => {
    const r = normalize('Nothing to see here.', LEX);
    expect(r.output).toBe(r.input);
    expect(r.changed).toBe(false);
    expect(r.replacements).toEqual([]);
  });

  it('returns whitespace-only input byte for byte, unchanged and with no replacements', () => {
    for (const text of ['', ' ', '   ', '\t', '\n', ' \t\r\n  ', '  ']) {
      const r = normalize(text, LEX);
      expect(r).toEqual({ input: text, output: text, replacements: [], changed: false });
    }
  });

  it('preserves whitespace, punctuation and possessives around matches', () => {
    const r = normalize("  Ashler's\tteam,  ashlar!\n(Cooper Nettie's)  ", LEX);
    expect(r.output).toBe("  Ashlr.AI's\tteam,  Ashlr.AI!\n(Kubernetes)  ");
  });

  it('keeps the possessive and the following word on multi-token matches', () => {
    const lex: Lexicon = {
      version: 1,
      terms: [
        { canonical: 'Ashlr.AI', aliases: ['Ashler AI'] },
        { canonical: 'Kwame Mensah', aliases: [] },
        { canonical: 'normalizeTranscript', aliases: [] },
      ],
    };
    expect(normalize("ashler ai's dashboard is down", lex).output).toBe("Ashlr.AI's dashboard is down");
    expect(normalize("kwamay mensa's pr is waiting", lex).output).toBe("Kwame Mensah's pr is waiting");
    expect(normalize('refactor normalise transcript to take options', lex).output).toBe('refactor normalizeTranscript to take options');
  });

  it('leaves text that already reads as a canonical alone, even next to a sound-alike term', () => {
    const lex: Lexicon = {
      version: 1,
      terms: [
        { canonical: 'Tadeusz Wróblewski', aliases: [] },
        { canonical: 'TTS', aliases: ['tee tee ess'] },
        { canonical: 'Wispr Flow', aliases: ['whisper flow'] },
        { canonical: 'Whisper', aliases: [] },
      ],
    };
    for (const text of ['remind Tadeusz Wróblewski about the offsite', "Wispr Flow's dashboard shows zero traffic"]) {
      const r = normalize(text, lex);
      expect(r.output).toBe(text);
      expect(r.changed).toBe(false);
      expect(r.replacements).toEqual([]);
    }
    expect(normalize('ping tadeusz wroblewski', lex).output).toBe('ping Tadeusz Wróblewski');
  });

  it('dryRun returns candidates without applying them', () => {
    const r = normalize('Ashler builds things', LEX, { dryRun: true });
    expect(r.output).toBe(r.input);
    expect(r.changed).toBe(false);
    expect(r.replacements).toHaveLength(1);
    expect(r.replacements[0]).toMatchObject({ original: 'Ashler', replacement: 'Ashlr.AI' });
  });

  it('honours minConfidence and pass toggles from options', () => {
    expect(normalize("Cooper Nettie's", LEX, { phonetic: false }).changed).toBe(false);
    expect(normalize('Ashlet', LEX, { fuzzy: false }).changed).toBe(false);
    expect(normalize('Ashlet', LEX, { minConfidence: 0.95 }).changed).toBe(false);
    expect(normalize('Ashlet', LEX, { minConfidence: 0.8 }).output).toBe('Ashlr.AI');
  });

  it('honours settings on the lexicon', () => {
    const strict: Lexicon = { ...LEX, settings: { phonetic: false, fuzzy: false } };
    expect(normalize("Cooper Nettie's and Ashlet", strict).changed).toBe(false);
    expect(normalize('Ashler', strict).output).toBe('Ashlr.AI');
  });

  it('is idempotent', () => {
    const inputs = [
      "Ashler's plan for Cooper Nettie's and Ashler AI; sass for all. Ashlr.AI ok.",
      'ashlr ai and AshlrAI and Ashlr-AI',
      'Deploy `Ashler` to https://ashler.io now Ashler.',
    ];
    for (const text of inputs) {
      const once = normalize(text, LEX).output;
      const twice = normalize(once, LEX).output;
      expect(twice).toBe(once);
      expect(normalize(once, LEX).changed).toBe(false);
    }
  });

  it('keeps replacement offsets relative to the original input', () => {
    const text = 'Ashler and Ashler';
    const r = normalize(text, LEX);
    for (const rep of r.replacements) expect(text.slice(rep.start, rep.end)).toBe(rep.original);
  });
});

describe('diffSummary', () => {
  it('formats one line per replacement', () => {
    const r = normalize("Ashler AI met Cooper Nettie's", LEX);
    const lines = diffSummary(r).split('\n');
    expect(lines[0]).toBe('"Ashler AI" -> "Ashlr.AI" (alias, 1.00)');
    expect(lines[1]).toMatch(/^"Cooper Nettie's" -> "Kubernetes" \(phonetic, 0\.\d{2}\)$/);
  });

  it('says No changes. when empty', () => {
    expect(diffSummary(normalize('plain text', LEX))).toBe('No changes.');
  });
});
