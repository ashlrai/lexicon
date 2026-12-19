/**
 * `buildIndex`: everything that depends only on the lexicon, precomputed once
 * so `findReplacements` can run over a transcript without touching a term
 * list. Exact aliases go in a map keyed by the folded form; phonetic keys go
 * in a second map; the fuzzy pass gets a flat list to scan.
 */
import { doubleMetaphone } from 'double-metaphone';
import type { Lexicon, Term } from '../types.js';
import {
  DEFAULT_MIN_CONFIDENCE,
  DOMAIN_SUFFIX,
  MAX_PHONETIC_KEYS_PER_TERM,
  MAX_WINDOW,
  PHONETIC_MIN_KEY,
  isNonWordToken,
} from './tuning.js';
import { alphaOnly, charMask, collapse, foldLower } from './text.js';
import { collapseWhitespace } from '../../util/text.js';

export interface AliasEntry {
  readonly termIndex: number;
  readonly term: Term;
  /** The alias exactly as given (or the implicit alias derived from the canonical). */
  readonly alias: string;
  /** Whitespace-squashed, case and diacritics preserved. */
  readonly norm: string;
  /** `norm` with diacritics folded and lowercased. */
  readonly normLower: string;
  /** Letters+digits only, case preserved / folded and lowercased. */
  readonly collapsedRaw: string;
  readonly collapsed: string;
  readonly tokenCount: number;
  /**
   * Offsets into the collapsed form where this alias's own spelling separates
   * one alphanumeric run from the next (see separatorOffsets).
   */
  readonly separators: ReadonlySet<number>;
  /** charMask(normLower): the fuzzy pass's constant-time reject. */
  readonly mask: number;
  /** True when listed by the user in term.aliases (as opposed to derived from the canonical). */
  readonly explicit: boolean;
}

/** Shared by every entry (and every term's never-list) that has no members. */
export const EMPTY_SET: ReadonlySet<never> = new Set<never>();

export interface PhoneticEntry {
  readonly termIndex: number;
  readonly term: Term;
  readonly alias: string;
  /** Alpha-only, diacritics-folded, lowercase form the key was computed from. */
  readonly alpha: string;
  /** Length of `alpha`. */
  readonly length: number;
  /** The double-metaphone primary key of `alpha`: this entry's key in `phoneticKeys`. */
  readonly key: string;
  /**
   * True when this alias has several tokens and its first (respectively last)
   * one carries no word sound of its own: "Claude 4", "Kubernetes 1". The
   * phonetic pass refuses a window with such an edge token unless the alias has
   * one in the same place, so "clawd 4" still reaches "Claude 4" while "cooper
   * netties 2" cannot reach plain "Kubernetes". See isNonWordToken.
   */
  readonly startsNonWord: boolean;
  readonly endsNonWord: boolean;
}

export interface MatcherIndex {
  readonly lexicon: Lexicon;
  readonly minConfidence: number;
  readonly phonetic: boolean;
  readonly fuzzy: boolean;
  readonly skipCode: boolean;
  /** settings.protectedWords, lowercased. Blocks every pass, including explicit aliases. */
  readonly protectedWords: ReadonlySet<string>;
  /** Largest token window worth examining (<= MAX_WINDOW). */
  readonly maxWindow: number;
  /** Largest token window for the fuzzy pass (max alias token count). */
  readonly maxFuzzyWindow: number;
  /** Shortest/longest alpha length among phonetic entries; used to prune windows cheaply. */
  readonly phoneticMinLen: number;
  readonly phoneticMaxLen: number;
  /** normLower (diacritics folded) -> entries */
  readonly exact: ReadonlyMap<string, readonly AliasEntry[]>;
  /** collapsed (diacritics folded) -> entries */
  readonly collapsed: ReadonlyMap<string, readonly AliasEntry[]>;
  /** phonetic key -> entries */
  readonly phoneticKeys: ReadonlyMap<string, readonly PhoneticEntry[]>;
  /**
   * token count -> entries (fuzzy only compares windows of equal token count),
   * each bucket sorted by `normLower.length` (stable), so the fuzzy pass can
   * skip straight to the lengths its length bound admits (see sortFuzzyBuckets).
   */
  readonly fuzzyBuckets: ReadonlyMap<number, readonly AliasEntry[]>;
  /** term index -> lowercased never-words (plain and collapsed forms) */
  readonly never: ReadonlyArray<ReadonlySet<string>>;
  /** term index -> true when the user listed at least one alias */
  readonly hasExplicitAliases: ReadonlyArray<boolean>;
  /**
   * Every alias entry (each also sits in `exact`, `collapsed` and
   * `fuzzyBuckets`) and every phonetic entry, in the order buildIndex created
   * them. matcher/serialize.ts writes these, so a cached index rebuilds every
   * map in the same order.
   */
  readonly aliasEntries: readonly AliasEntry[];
  readonly phoneticEntries: readonly PhoneticEntry[];
}

export function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** True when every token is one or two letters: an acronym spelled out letter by letter. */
export function isSpelledOut(norm: string): boolean {
  return norm.split(' ').every((t) => alphaOnly(t).length <= 2);
}

const ALNUM_RE = /[\p{L}\p{N}]/u;

/**
 * Offsets, counted in the collapsed (letters and digits only) form, where `s`
 * separates one alphanumeric run from the next: `Ashlr.AI` -> {5},
 * `Wispr Flow` -> {5}, `Next.js` -> {4}, `LexiconFile` -> {} (an empty set: a
 * case hump is a spelling convention, not a separator anyone can hear).
 *
 * The exact pass compares a window against an alias with every separator
 * removed, so "ashlr ai" and "lexiconfile" reach `Ashlr.AI` and `LexiconFile`
 * through the same map. These offsets are what tells the two apart: the window
 * "ashlr ai" breaks where `Ashlr.AI` already breaks, while "lexicon file"
 * breaks where `LexiconFile` does not, and that second boundary is the
 * matcher's invention rather than anything the user wrote. See
 * INVENTED_BOUNDARY_CONFIDENCE.
 *
 * Computed on the diacritics-folded, lowercased form, because that is what
 * `collapse` counts: folding can change a string's length (ss for ß, th for þ).
 *
 * The empty result is the shared EMPTY_SET (callers only read it), so the
 * common no-separator spelling does not allocate a Set per call.
 */
export function separatorOffsets(s: string): ReadonlySet<number> {
  const out = new Set<number>();
  let n = 0;
  let gap = false;
  for (const ch of foldLower(s)) {
    if (ALNUM_RE.test(ch)) {
      if (gap && n > 0) out.add(n);
      gap = false;
      n++;
    } else if (n > 0) {
      gap = true;
    }
  }
  return out.size === 0 ? EMPTY_SET : out;
}

/** Implicit aliases every canonical gets: itself and, for domain-like names, the stem. */
export function implicitAliases(canonical: string): string[] {
  const out = [canonical];
  const m = DOMAIN_SUFFIX.exec(canonical);
  if (m) out.push(m[1]);
  return out;
}

/**
 * Suffixes STT writes as their own word after a garbled stem ("ashlar ai",
 * "ashler a.i."). Ones that are also everyday words (co, me, so, sh, app) are
 * left out: "mined so much" must not become "Mind.so much".
 */
const SPOKEN_DOMAIN_SUFFIXES: ReadonlySet<string> = new Set(['ai', 'io', 'dev', 'com', 'net', 'org', 'xyz', 'gg']);

/**
 * For a domain-like canonical, each explicit one-word alias also matches with
 * the suffix spoken after it: `Ashlr.AI` with alias `Ashlar` gets `Ashlar ai`.
 * Without it the alias claimed only "ashlar" and "ashlar ai" came out as
 * "Ashlr.AI ai". The suffix is matched separator-insensitively like any alias,
 * so "ashlar a.i." is covered too. STT also writes the spoken dot as a word
 * ("ashlar dot ai") and spells a two-letter suffix out ("ashlar a i"), so both
 * of those forms come along as well.
 */
function suffixedAliases(canonical: string, aliases: readonly string[]): string[] {
  const m = DOMAIN_SUFFIX.exec(canonical);
  if (!m) return [];
  const suffix = m[2].toLowerCase();
  if (!SPOKEN_DOMAIN_SUFFIXES.has(suffix)) return [];
  const out: string[] = [];
  for (const alias of aliases) {
    const a = collapseWhitespace(alias);
    if (!a || /\s/.test(a) || foldLower(a).endsWith(suffix)) continue;
    out.push(`${a} ${suffix}`, `${a} dot ${suffix}`);
    if (suffix.length === 2) out.push(`${a} ${suffix[0]} ${suffix[1]}`);
  }
  return out;
}

/**
 * Sort every fuzzy bucket by `normLower.length`, keeping creation order among
 * equal lengths. The fuzzy pass rejects an entry whose length is too far from
 * the window's before it computes anything; with the bucket sorted it starts
 * at the first admissible length and stops past the last one instead of
 * testing every alias of the lexicon for every window. Which entries pass is
 * unchanged, and so is the result: entries of one term at one confidence
 * yield the same candidate in any order.
 */
export function sortFuzzyBuckets(buckets: Map<number, AliasEntry[]>): void {
  for (const list of buckets.values()) list.sort((a, b) => a.normLower.length - b.normLower.length);
}

/** Index of the first entry in a sorted bucket whose `normLower.length` is at least `len`. */
export function firstAtLeast(bucket: readonly AliasEntry[], len: number): number {
  let lo = 0;
  let hi = bucket.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bucket[mid].normLower.length < len) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function buildIndex(lexicon: Lexicon): MatcherIndex {
  const settings = lexicon.settings ?? {};
  const exact = new Map<string, AliasEntry[]>();
  const collapsed = new Map<string, AliasEntry[]>();
  const phoneticKeys = new Map<string, PhoneticEntry[]>();
  const fuzzyBuckets = new Map<number, AliasEntry[]>();
  const never: ReadonlySet<string>[] = [];
  const hasExplicitAliases: boolean[] = [];
  const aliasEntries: AliasEntry[] = [];
  const phoneticEntries: PhoneticEntry[] = [];
  let maxWindow = 1;
  let maxFuzzyWindow = 1;
  let phoneticMinLen = Number.POSITIVE_INFINITY;
  let phoneticMaxLen = 0;

  lexicon.terms.forEach((term, termIndex) => {
    const neverSet = new Set<string>();
    for (const w of term.never ?? []) {
      const n = foldLower(collapseWhitespace(w));
      if (!n) continue;
      neverSet.add(n);
      neverSet.add(collapse(n));
    }
    // A shared empty set: most terms carry no never-words, and the matcher
    // only ever reads this set (`blocked`), so thousands of empty Sets were
    // built (and GC'd) per index for nothing.
    never.push(neverSet.size === 0 ? EMPTY_SET : neverSet);
    hasExplicitAliases.push(term.aliases.some((a) => collapseWhitespace(a).length > 0));

    const seen = new Set<string>();
    const termKeys = new Set<string>();
    const candidates: Array<{ alias: string; explicit: boolean }> = [
      ...implicitAliases(term.canonical).map((alias) => ({ alias, explicit: false })),
      ...term.aliases.map((alias) => ({ alias, explicit: true })),
      ...suffixedAliases(term.canonical, term.aliases).map((alias) => ({ alias, explicit: false })),
    ];

    for (const { alias, explicit } of candidates) {
      const norm = collapseWhitespace(alias);
      if (!norm) continue;
      const normLower = foldLower(norm);
      const collapsedRaw = norm.replace(/[^\p{L}\p{N}]+/gu, '');
      const collapsedLower = collapse(norm);
      if (!collapsedLower) continue;
      // Explicit wins over implicit when the user lists the canonical itself.
      const dedupeKey = `${normLower}\u0000${explicit ? 1 : 0}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const aliasTokens = normLower.split(' ');
      const tokenCount = aliasTokens.length;
      const startsNonWord = tokenCount > 1 && isNonWordToken(aliasTokens[0]);
      const endsNonWord = tokenCount > 1 && isNonWordToken(aliasTokens[tokenCount - 1]);
      const entry: AliasEntry = {
        termIndex,
        term,
        alias,
        norm,
        normLower,
        collapsedRaw,
        collapsed: collapsedLower,
        tokenCount,
        separators: separatorOffsets(norm),
        mask: charMask(normLower),
        explicit,
      };
      aliasEntries.push(entry);
      push(exact, normLower, entry);
      push(collapsed, collapsedLower, entry);
      push(fuzzyBuckets, tokenCount, entry);
      maxWindow = Math.max(maxWindow, tokenCount);
      maxFuzzyWindow = Math.max(maxFuzzyWindow, tokenCount);

      // Phonetic key, capped per term. Spelled-out letters ("j w t", "ay ar ar")
      // exist for the exact pass only: their keys are one or two consonants
      // that every second English word shares.
      const alpha = alphaOnly(norm);
      if (alpha.length >= 3 && !isSpelledOut(norm) && termKeys.size < MAX_PHONETIC_KEYS_PER_TERM) {
        const key = doubleMetaphone(alpha)[0];
        if (key.length >= PHONETIC_MIN_KEY) {
          const dedupePhonetic = `${key}\u0000${alpha.length}`;
          if (!termKeys.has(dedupePhonetic)) {
            termKeys.add(dedupePhonetic);
            const phoneticEntry: PhoneticEntry = { termIndex, term, alias, alpha, length: alpha.length, key, startsNonWord, endsNonWord };
            phoneticEntries.push(phoneticEntry);
            push(phoneticKeys, key, phoneticEntry);
            phoneticMinLen = Math.min(phoneticMinLen, alpha.length);
            phoneticMaxLen = Math.max(phoneticMaxLen, alpha.length);
            // STT tends to split one long word into several ("pie dentic"), so
            // allow windows wide enough to reassemble it. The alias's own
            // no-sound tokens are counted on top: `alpha` drops them, so
            // "Postgres 16" budgets two tokens for a garble that needs three
            // ("post gres 16") and the 16 was left stranded beside the rewrite.
            const noSound = aliasTokens.filter((t) => isNonWordToken(t)).length;
            maxWindow = Math.max(maxWindow, Math.ceil(alpha.length / 4) + noSound);
          }
        }
      }
    }
  });

  if (!Number.isFinite(phoneticMinLen)) phoneticMinLen = 0;
  sortFuzzyBuckets(fuzzyBuckets);

  const protectedWords = new Set<string>();
  for (const w of settings.protectedWords ?? []) {
    const n = foldLower(collapseWhitespace(w));
    if (n) protectedWords.add(n);
  }

  return {
    lexicon,
    hasExplicitAliases,
    minConfidence: settings.minConfidence ?? DEFAULT_MIN_CONFIDENCE,
    phonetic: settings.phonetic ?? true,
    fuzzy: settings.fuzzy ?? true,
    skipCode: settings.skipCode ?? true,
    protectedWords,
    maxWindow: Math.min(MAX_WINDOW, maxWindow),
    maxFuzzyWindow: Math.min(MAX_WINDOW, maxFuzzyWindow),
    phoneticMinLen,
    phoneticMaxLen,
    exact,
    collapsed,
    phoneticKeys,
    fuzzyBuckets,
    never,
    aliasEntries,
    phoneticEntries,
  };
}
