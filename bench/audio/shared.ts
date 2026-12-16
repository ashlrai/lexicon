/**
 * What bench/audio/run.ts and bench/audio/compare.ts have in common: the
 * sentence corpus, the transcript cache and its keys, and the text folding
 * both score with. compare.ts re-scores the transcripts run.ts cached, so the
 * two must agree on every one of these; one copy is how they do.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATEGORIES, type BenchCategory } from '../lib.js';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const SENTENCES = join(HERE, 'sentences.jsonl');
export const OUT_DIR = join(HERE, 'out');
export const CACHE_PATH = join(OUT_DIR, 'transcripts.json');

export const DEFAULT_MODELS = ['base.en', 'small.en'];
export const DEFAULT_VOICES = ['Samantha', 'Daniel', 'Karen'];

// ---------------------------------------------------------------------------
// Corpus
// ---------------------------------------------------------------------------

export interface Sentence {
  id: string;
  category: BenchCategory;
  /** Ground truth: what the speaker meant, canonical spellings included. */
  expected: string;
  /** What is fed to TTS. Differs from `expected` only where the spelling would be mispronounced. */
  spoken: string;
  terms: string[];
  note?: string;
}

export function loadSentences(path: string = SENTENCES): Sentence[] {
  const lines = readFileSync(path, 'utf8').split('\n').filter((l) => l.trim().length > 0);
  const seen = new Set<string>();
  return lines.map((line, i) => {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (err) {
      throw new Error(`sentences line ${i + 1}: invalid JSON (${(err as Error).message})`);
    }
    if (typeof raw !== 'object' || raw === null) throw new Error(`sentences line ${i + 1}: not an object`);
    const c = raw as Record<string, unknown>;
    const str = (k: string): string => {
      if (typeof c[k] !== 'string') throw new Error(`sentences line ${i + 1}: "${k}" must be a string`);
      return c[k] as string;
    };
    const id = str('id');
    if (seen.has(id)) throw new Error(`sentences line ${i + 1}: duplicate id "${id}"`);
    seen.add(id);
    const category = str('category') as BenchCategory;
    if (!CATEGORIES.includes(category)) throw new Error(`sentences line ${i + 1} (${id}): unknown category "${category}"`);
    const expected = str('expected');
    if (!Array.isArray(c.terms) || !c.terms.every((t) => typeof t === 'string')) {
      throw new Error(`sentences line ${i + 1} (${id}): "terms" must be a string array`);
    }
    const terms = c.terms as string[];
    for (const t of terms) {
      if (!expected.includes(t)) throw new Error(`sentences line ${i + 1} (${id}): expected text does not contain term "${t}"`);
    }
    const spoken = c.spoken === undefined ? expected : str('spoken');
    const out: Sentence = { id, category, expected, spoken, terms };
    if (c.note !== undefined) out.note = str('note');
    return out;
  });
}

// ---------------------------------------------------------------------------
// Transcript cache
// ---------------------------------------------------------------------------

export interface TranscriptCache {
  version: 1;
  entries: Record<string, { heard: string; at: string }>;
}

export function hash8(s: string): string {
  return createHash('sha1').update(s).digest('hex').slice(0, 8);
}

/** Cache key of one clip's transcript. `prompt` is the whisper prompt text, undefined for an unprompted run. */
export function cacheKey(model: string, prompt: string | undefined, voice: string, s: Pick<Sentence, 'id' | 'spoken'>): string {
  const p = prompt === undefined ? 'nop' : `p:${hash8(prompt)}`;
  return `${model}|${p}|${voice}|${s.id}|${hash8(s.spoken)}`;
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

const DIACRITICS: Record<string, string> = { ø: 'o', ł: 'l', ß: 'ss', æ: 'ae', œ: 'oe', đ: 'd' };

export function fold(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[øłßæœđ]/g, (ch) => DIACRITICS[ch] ?? ch);
}

/** Strip leading/trailing punctuation from a token, keep internal (Ashlr.AI, Next.js). */
export function stripEdges(tok: string): string {
  return tok.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

/** Whitespace-separated tokens, edge punctuation kept; a token that is only punctuation is dropped. */
export function rawTokens(s: string): string[] {
  return s.replace(/[‘’]/g, "'").split(/\s+/).filter((t) => stripEdges(t).length > 0);
}

export function tokens(s: string): string[] {
  return rawTokens(s).map(stripEdges);
}

/** Case- and punctuation-insensitive sentence key. Internal punctuation is kept, so "Ashlr AI" != "Ashlr.AI". */
export function loose(s: string): string {
  return tokens(fold(s).toLowerCase()).join(' ');
}
