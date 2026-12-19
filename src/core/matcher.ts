/**
 * Matching core. Pure functions, no IO.
 *
 * buildIndex() (./matcher/build.ts) precomputes everything that depends only
 * on the lexicon; findReplacements() tokenizes the input once and slides token
 * windows over it, trying three passes per window in priority order (exact
 * alias, phonetic, fuzzy), then resolves overlaps: exact alias hits first, then
 * inexact hits that do not overlap them (longest span wins, earlier start on
 * ties).
 *
 * The pieces live next door and are re-exported here, because `./matcher.js`
 * is the import path core/index.ts and the tests use:
 *   ./matcher/tuning.ts    every threshold and weight (what the bench measures)
 *   ./matcher/text.ts      folding, phonetic keys, edit distance
 *   ./matcher/tokenize.ts  tokens and the ranges to skip
 *   ./matcher/build.ts     buildIndex and the index shape
 */
import { doubleMetaphone } from 'double-metaphone';
import { distance } from 'fastest-levenshtein';
import type { MatchReason, NormalizeOptions, Replacement } from './types.js';
import {
  ALIASED_PLAIN_WORD_MIN,
  DEFAULT_MIN_CONFIDENCE,
  FUNCTION_WORDS,
  INVENTED_BOUNDARY_CONFIDENCE,
  PHONETIC_BASE,
  PHONETIC_LENGTH_WEIGHT,
  PHONETIC_LONE_TOKEN_MIN_SIM,
  PHONETIC_MIN_KEY,
  PHONETIC_MIN_WINDOW,
  VOWEL_RE,
  isNonWordToken,
  loneTokenMinSim,
} from './matcher/tuning.js';
import { alphaOnly, charMask, foldLower, maskDistanceBound, similarity } from './matcher/text.js';
import { collapseWhitespace } from '../util/text.js';
import { STOPLIST } from './stoplist.js';
import { tokenize } from './matcher/tokenize.js';
import type { Token } from './matcher/tokenize.js';
import { firstAtLeast, separatorOffsets } from './matcher/build.js';
import type { AliasEntry, MatcherIndex, PhoneticEntry } from './matcher/build.js';
import { declineCollapsedMentions } from './matcher/enumeration.js';

export { DEFAULT_MIN_CONFIDENCE } from './matcher/tuning.js';
export { phoneticKey, similarity } from './matcher/text.js';
export { buildIndex, separatorOffsets } from './matcher/build.js';
export type { AliasEntry, MatcherIndex, PhoneticEntry } from './matcher/build.js';
/** Re-exported from stoplist.ts: core/index.ts has always surfaced it through here. */
export { STOPLIST } from './stoplist.js';

interface WindowView {
  readonly start: number;
  readonly end: number;
  readonly original: string;
  /** `original` without a trailing possessive ('s / ’s); same as original when none. */
  readonly stem: string;
  readonly norm: string;
  readonly normLower: string;
  readonly collapsedRaw: string;
  readonly collapsed: string;
  readonly tokenCount: number;
  /** Every token is a stoplist/protected word. */
  readonly allStop: boolean;
  /**
   * Every token is a stoplist word, a protected word, or a 1-2 character abbreviation, with at
   * least one real stoplist word. Blocks phonetic/fuzzy only: "ms window" must never become a
   * person's name, but the implicit alias "open ai" -> OpenAI still matches exactly.
   */
  readonly mostlyStop: boolean;
  /** Some token is a protected word (settings.protectedWords). */
  readonly anyProtected: boolean;
  /** Multi-token window whose first or last token is a function word (see FUNCTION_WORDS). */
  readonly edgeFunctionWord: boolean;
  /**
   * Multi-token window whose first (respectively last) token carries no word
   * sound: a bare numeral or a spelled-out abbreviation (see isNonWordToken).
   * Checked against the alias in the phonetic pass only, where such a token is
   * free and would widen the span for nothing.
   */
  readonly edgeNonWordStart: boolean;
  readonly edgeNonWordEnd: boolean;
  /** Single-token window (any case): held to ALIASED_PLAIN_WORD_MIN in the phonetic pass against terms with explicit aliases. */
  readonly loneToken: boolean;
  /**
   * Single all-lowercase word: held to ALIASED_PLAIN_WORD_MIN in the fuzzy pass
   * as well. A hyphenated compound of all-lowercase words counts, because it is
   * one ordinary lowercase word of English written with a hyphen in it
   * ("per-category", "well-known", "sign-in"); the tokenizer keeps the hyphen,
   * so it arrives as one token, and the bar this feeds exists for exactly that
   * shape. Nothing else the tokenizer can leave inside a token does: a dot
   * marks a written name or an abbreviation rather than prose ("node.js",
   * "i.e"), and an apostrophe survives only in a contraction, which no
   * canonical is close enough to for the bar to reach.
   */
  readonly plainWord: boolean;
  readonly digitsOnly: boolean;
  /** The \p{N} characters inside the window, in order ("kubernetes1" -> "1"); '' when none. */
  readonly digits: string;
}

interface Candidate extends Replacement {
  readonly termIndex: number;
  /**
   * A claim: the span already reads as the canonical, so nothing is rewritten,
   * but the span still takes part in overlap resolution so no other term can
   * grab a token inside it ("Tadeusz" in "Tadeusz Wróblewski" is not TTS).
   * Claims are dropped from the result.
   */
  readonly noop: boolean;
}

const REASON_RANK: Record<MatchReason, number> = { alias: 0, phonetic: 1, fuzzy: 2 };

/** Every \p{N} character of a spelling, in order: "Ubuntu 22.04" -> "2204". */
const DIGIT_CHARS_RE = /\p{N}/gu;

function digitsOf(s: string): string {
  const m = s.match(DIGIT_CHARS_RE);
  return m === null ? '' : m.join('');
}

/**
 * Identifier glue. A window whose first token is directly preceded (no
 * whitespace) by one of GLUE_BEFORE, or whose end is directly followed by one
 * of GLUE_AFTER, is part of a typed identifier, never a dictated garble:
 * `@ashlr/lexicon`, `ashlrai/lexicon`, `ashlr_core`, `#ashlr`, `~/ashlr`,
 * `C:\ashlr`, `-ashlr`. No pass considers it, the exact alias pass included
 * (the implicit stem alias of Ashlr.AI turned `@ashlr/lexicon` into
 * `@Ashlr.AI/lexicon` in production). Only the characters outside the window
 * are examined, so an alias that itself carries a hyphen ("ashler-ai") still
 * matches as one window. A hyphen after the window is not glue (`ashler- it`
 * keeps matching; a glued `ashler-core` is one token and matches nothing), and
 * neither is a possessive `'s` or sentence punctuation, so "ashler's team" and
 * "ashler." are rewritten as before.
 * Skipped ranges (code spans, URLs, paths) are handled by the tokenizer; this
 * is the complement for glue the range regexes cannot see.
 */
const GLUE_BEFORE: ReadonlySet<string> = new Set(['@', '/', '#', ':', '\\', '~', '_', '-']);
const GLUE_AFTER: ReadonlySet<string> = new Set(['/', '\\', '_']);

/** True when the character right after `end` glues the window to an identifier (see GLUE_AFTER). */
function gluedAfter(text: string, end: number): boolean {
  return GLUE_AFTER.has(text.charAt(end));
}

function isBetter(a: Candidate, b: Candidate | undefined): boolean {
  if (!b) return true;
  if (a.confidence !== b.confidence) return a.confidence > b.confidence;
  if (REASON_RANK[a.reason] !== REASON_RANK[b.reason]) return REASON_RANK[a.reason] < REASON_RANK[b.reason];
  return a.termIndex < b.termIndex;
}

/**
 * A lone all-lowercase word of English, hyphenated compounds included. See
 * WindowView.plainWord for why the hyphen is in and the dot and apostrophe
 * are not.
 */
const PLAIN_WORD_RE = /^\p{Ll}+(?:-\p{Ll}+)*$/u;

/** A word of four or more letters ending in a single "s" (not "ss"): a plain English plural. */
const PLURAL_RE = /^\p{L}{3,}(?<![sS])s$/u;

function makeView(
  text: string,
  tokens: readonly Token[],
  from: number,
  to: number,
  possessiveBase: boolean,
  protectedWords: ReadonlySet<string>,
): WindowView {
  const first = tokens[from];
  const last = tokens[to];
  const end = possessiveBase ? last.baseEnd : last.end;
  const parts: string[] = [];
  const lowerParts: string[] = [];
  let allStop = true;
  let anyProtected = false;
  let stopCount = 0;
  let mostlyStop = true;
  for (let i = from; i <= to; i++) {
    const t = tokens[i];
    const useBase = i === to && possessiveBase;
    parts.push(useBase ? t.base : t.text);
    lowerParts.push(useBase ? t.baseLower : t.textLower);
    const lower = t.baseLower;
    const isProtected = protectedWords.has(lower);
    if (isProtected) anyProtected = true;
    const isStop = STOPLIST.has(lower);
    if (isStop) stopCount++;
    if (!isProtected && !isStop) allStop = false;
    if (!isProtected && !isStop && lower.length > 2) mostlyStop = false;
  }
  if (stopCount === 0) mostlyStop = false;
  const norm = parts.join(' ');
  const normLower = lowerParts.join(' ');
  const collapsedRaw = norm.replace(/[^\p{L}\p{N}]+/gu, '');
  const collapsed = normLower.replace(/[^\p{L}\p{N}]+/gu, '');
  return {
    start: first.start,
    end,
    original: text.slice(first.start, end),
    stem: text.slice(first.start, last.baseEnd),
    norm,
    normLower,
    collapsedRaw,
    collapsed,
    tokenCount: to - from + 1,
    allStop,
    mostlyStop,
    anyProtected,
    edgeFunctionWord: to > from && (FUNCTION_WORDS.has(first.baseLower) || FUNCTION_WORDS.has(last.baseLower)),
    edgeNonWordStart: to > from && isNonWordToken(first.baseLower),
    edgeNonWordEnd: to > from && isNonWordToken(last.baseLower),
    loneToken: from === to,
    plainWord: from === to && PLAIN_WORD_RE.test(norm),
    digitsOnly: /^\p{N}+$/u.test(collapsedRaw),
    digits: digitsOf(collapsed),
  };
}

/**
 * True when the window breaks an alphanumeric run somewhere the alias does not:
 * "lexicon file" against LexiconFile, "open ai" against OpenAI. The exact pass
 * strips every separator before comparing, so such a window is letter-for-letter
 * right and boundary-for-boundary a guess. Explicit aliases are exempt, on the
 * same principle that exempts them from the stoplist: the user wrote the string
 * down. See INVENTED_BOUNDARY_CONFIDENCE.
 *
 * Module scope and no memo on purpose. `findBest` runs for every window in the
 * text and this runs only for a window one of the exact maps already answered,
 * which is almost none of them; a closure or a cache per window would cost more
 * than it saves.
 */
function inventsBoundary(view: WindowView, e: AliasEntry): boolean {
  if (e.explicit) return false;
  for (const off of separatorOffsets(view.norm)) if (!e.separators.has(off)) return true;
  return false;
}

const phoneticLengths = new WeakMap<readonly PhoneticEntry[], readonly PhoneticEntry[]>();

/** Internal length index; weak ownership lets replaced pack indexes be collected. */
export function phoneticCandidates(entries: readonly PhoneticEntry[], length: number, minConfidence: number): readonly PhoneticEntry[] {
  const ratio = 1 - (1 - minConfidence / PHONETIC_BASE) / PHONETIC_LENGTH_WEIGHT;
  if (entries.length < 64 || ratio <= 0) return entries;
  let sorted = phoneticLengths.get(entries);
  if (!sorted) {
    sorted = [...entries].sort((a, b) => a.length - b.length);
    phoneticLengths.set(entries, sorted);
  }
  const lowerBound = (length: number): number => {
    let lo = 0, hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid].length < length) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  // One character of slack protects floating-point boundaries; the caller
  // retains the exact confidence check and term-order tie breaking.
  return sorted.slice(lowerBound(Math.floor(ratio * length) - 1), lowerBound(Math.ceil(length / ratio) + 2));
}

/**
 * What a context-gated term needs to see: the text's tokens (skipped regions
 * included, `locus doctor` in backticks is still fleet talk), the window
 * under trial (its own tokens are not evidence), and every gated term's
 * context items as folded token runs (see MatchScope.contexts).
 */
interface MatchScope {
  readonly tokens: readonly Token[];
  readonly externalTokens: readonly (readonly Token[])[];
  readonly from: number;
  readonly to: number;
  /** termIndex -> context items, each split into folded tokens. */
  readonly contexts: ReadonlyMap<number, readonly (readonly string[])[]>;
}

/**
 * True when a context item of the term `termIndex` appears in the text as
 * consecutive tokens, all of them outside the matched window [scope.from,
 * scope.to]: the span being tried cannot be its own evidence, so `locus`
 * with `context: [locus]` does not turn "ask Lucas about locus" into two
 * "locus" by citing itself. A term not in `contexts` is ungated.
 */
function contextPresent(scope: MatchScope, termIndex: number): boolean {
  const items = scope.contexts.get(termIndex);
  if (items === undefined) return true;
  const { tokens, from, to } = scope;
  for (const item of items) {
    const len = item.length;
    for (const tokens of scope.externalTokens) for (let p = 0; p + len <= tokens.length; p++) {
      if (item.every((word, k) => tokens[p + k].textLower === word || tokens[p + k].baseLower === word)) return true;
    }
    for (let p = 0; p + len <= tokens.length; p++) {
      // `to` is inclusive (makeView's last-token index): a run overlapping the
      // window is not evidence; one starting after `to` is ("Lucas phantom").
      if (p + len - 1 >= from && p <= to) continue;
      let hit = true;
      for (let k = 0; k < len; k++) {
        const token = tokens[p + k];
        if (token.textLower !== item[k] && token.baseLower !== item[k]) {
          hit = false;
          break;
        }
      }
      if (hit) return true;
    }
  }
  return false;
}

function findBest(view: WindowView, index: MatcherIndex, opts: Required<Pick<NormalizeOptions, 'minConfidence' | 'phonetic' | 'fuzzy' | 'skipCode'>>, scope: MatchScope): Candidate | undefined {
  // Held in an object read through a getter: TS does not invalidate narrowing of
  // a local across the closure calls below, so a plain `let best` narrows to never.
  const state: { best: Candidate | undefined } = { best: undefined };
  const current = (): Candidate | undefined => state.best;

  // Already canonical (possibly with a possessive: "Ashlr.AI's" stays as is).
  const alreadyCanonical = (entry: AliasEntry | PhoneticEntry): boolean =>
    view.original === entry.term.canonical || view.stem === entry.term.canonical;

  const blocked = (entry: AliasEntry | PhoneticEntry): boolean => {
    if (alreadyCanonical(entry)) return true;
    const never = index.never[entry.termIndex];
    return never.has(view.normLower) || never.has(view.collapsed);
  };

  const consider = (entry: AliasEntry | PhoneticEntry, reason: MatchReason, confidence: number): void => {
    // Neither inexact pass prices a digit: the phonetic key drops them and the
    // fuzzy score counts them as one ordinary edit, so "kubernetes1" reached
    // "Kubernetes" at 0.91 and the rewrite deleted the 1 (and "gpt4" lost the
    // 4). An exact hit already compared the collapsed forms, digits included,
    // and an explicit alias is user intent, so only the inexact passes ask:
    // the window's digits must be the canonical's own. "claude4" -> "Claude 4"
    // keeps the 4; "kubernetes1" -> "Kubernetes" and "windows11" -> "Windows"
    // are refused rather than silently losing the version.
    if (reason !== 'alias' && view.digits !== '' && view.digits !== digitsOf(entry.term.canonical)) return;
    const cand: Candidate = {
      start: view.start,
      end: view.end,
      original: view.original,
      replacement: entry.term.canonical,
      canonical: entry.term.canonical,
      reason,
      confidence,
      termIndex: entry.termIndex,
      noop: view.original === entry.term.canonical,
    };
    // A context-gated term only rewrites where its context is present: "Lucas"
    // becomes `locus` in fleet talk and stays a person's name elsewhere. An
    // already-canonical span still claims itself either way, or "locus" in a
    // context-free text would be left for another term to rewrite.
    if (!cand.noop && entry.term.context !== undefined && entry.term.context.length > 0 && !contextPresent(scope, entry.termIndex)) return;
    if (isBetter(cand, state.best)) state.best = cand;
  };

  // --- pass a: exact alias (plain, then punctuation-stripped) ---------------
  const tryExact = (entries: readonly AliasEntry[] | undefined, viaCollapsed: boolean): void => {
    if (!entries) return;
    for (const e of entries) {
      if (e.term.caseSensitive) {
        if (viaCollapsed ? e.collapsedRaw !== view.collapsedRaw : e.norm !== view.norm) continue;
      }
      if (view.anyProtected) continue;
      if (!e.explicit && view.allStop) continue;
      if (alreadyCanonical(e)) {
        // Claim the span (see Candidate.noop); the possessive-base view is the
        // one that equals the canonical when the text reads "Wispr Flow's".
        if (view.original === e.term.canonical) consider(e, 'alias', 1);
        continue;
      }
      if (blocked(e)) continue;
      const confidence = inventsBoundary(view, e) ? INVENTED_BOUNDARY_CONFIDENCE : 1;
      // The only place minConfidence reaches the exact pass: an invented
      // boundary is the one thing in it the user did not spell out.
      if (confidence < opts.minConfidence) continue;
      consider(e, 'alias', confidence);
    }
  };
  tryExact(index.exact.get(view.normLower), false);
  if (!current()) tryExact(index.collapsed.get(view.collapsed), true);
  const exactHit = current();
  if (exactHit) return exactHit;

  // Shared guards for the inexact passes.
  if (view.allStop || view.mostlyStop || view.anyProtected || view.digitsOnly || view.edgeFunctionWord) return undefined;
  const barFor = (termIndex: number, lone: boolean): number =>
    lone && index.hasExplicitAliases[termIndex] ? Math.max(opts.minConfidence, ALIASED_PLAIN_WORD_MIN) : opts.minConfidence;

  // --- pass b: phonetic -----------------------------------------------------
  if (opts.phonetic && index.phoneticKeys.size > 0) {
    const alpha = alphaOnly(view.collapsed);
    if (
      alpha.length >= 3 &&
      alpha.length * 2 >= index.phoneticMinLen &&
      alpha.length <= index.phoneticMaxLen * 2
    ) {
      const key = doubleMetaphone(alpha)[0];
      const entries = key.length >= PHONETIC_MIN_KEY ? index.phoneticKeys.get(key) : undefined;
      if (entries) {
        for (const e of phoneticCandidates(entries, alpha.length, opts.minConfidence)) {
          // Phonetic keys cannot honour case; case-sensitive terms are exact/fuzzy only.
          if (e.term.caseSensitive) continue;
          // A numeral or a spelled-out abbreviation at either end costs the
          // length ratio nothing, so the window grows over it for free and then
          // wins on span length. Refuse it, unless the alias has the same kind
          // of token in the same place and the window is covering it rather
          // than swallowing it: the version number in "Claude 4" or
          // "Kubernetes 1" is part of the name, and blocking the window that
          // spans it left the shorter window to rewrite "cooper netties 1" as
          // "Kubernetes 1 1". See isNonWordToken.
          if (view.edgeNonWordStart && !e.startsNonWord) continue;
          if (view.edgeNonWordEnd && !e.endsNonWord) continue;
          if (alpha.length < Math.min(PHONETIC_MIN_WINDOW, e.length)) continue;
          const max = Math.max(alpha.length, e.length);
          const diffRatio = Math.abs(alpha.length - e.length) / max;
          const confidence = PHONETIC_BASE * (1 - diffRatio * PHONETIC_LENGTH_WEIGHT);
          if (confidence < barFor(e.termIndex, view.loneToken)) continue;
          if (view.loneToken) {
            const sim = similarity(alpha, e.alpha);
            // A short key is weak evidence; the spelling has to agree too
            // ("lacks" / "locus" share LKS at similarity 0.6).
            if (sim < loneTokenMinSim(key.length)) continue;
            // A lone token that keys alike only because metaphone dropped its
            // initial vowel ("inter" / "entire") is a different word, not a garble.
            if (
              alpha.charCodeAt(0) !== e.alpha.charCodeAt(0) &&
              (VOWEL_RE.test(alpha) || VOWEL_RE.test(e.alpha)) &&
              sim < PHONETIC_LONE_TOKEN_MIN_SIM
            ) {
              continue;
            }
          }
          if (blocked(e)) continue;
          consider(e, 'phonetic', confidence);
        }
      }
    }
  }

  // --- pass c: fuzzy --------------------------------------------------------
  if (opts.fuzzy && view.normLower.length >= 4 && view.tokenCount <= index.maxFuzzyWindow) {
    const bucket = index.fuzzyBuckets.get(view.tokenCount);
    if (bucket) {
      const wlen = view.normLower.length;
      // The bucket is sorted by length (see sortFuzzyBuckets). An entry passes
      // the length check below only if its length is within
      // [minConfidence * wlen, wlen / minConfidence]; one character of slack on
      // each side keeps floating-point rounding on the side of looking, and the
      // exact check still decides.
      const m = opts.minConfidence;
      const windowMask = charMask(view.normLower);
      const lowest = Math.floor(m * wlen) - 1;
      const highest = m > 0 ? Math.ceil(wlen / m) + 1 : Number.POSITIVE_INFINITY;
      for (let k = lowest > 0 ? firstAtLeast(bucket, lowest) : 0; k < bucket.length; k++) {
        const e = bucket[k];
        if (e.normLower.length > highest) break;
        const max = Math.max(wlen, e.normLower.length);
        // similarity <= 1 - |lenDiff| / max, so prune before running any edit distance.
        if (Math.abs(wlen - e.normLower.length) > (1 - opts.minConfidence) * max) continue;
        const bar = barFor(e.termIndex, view.plainWord);
        // Case-insensitive pairs compare normLower, which the masks cover.
        if (!e.term.caseSensitive && 1 - maskDistanceBound(windowMask, e.mask) / max < bar) continue;
        const a = e.term.caseSensitive ? view.norm : view.normLower;
        const b = e.term.caseSensitive ? e.norm : e.normLower;
        // A swap saves at most one edit over plain Levenshtein, so the
        // transposition-aware distance is at least half of it: bound with the
        // bit-parallel distance first and only run the O(n*m) OSA on near misses.
        if (1 - Math.ceil(distance(a, b) / 2) / max < bar) continue;
        const sim = similarity(a, b);
        if (sim < bar) continue;
        const soFar = current();
        // Equal scores still need isBetter's reason and term-order tie break;
        // buckets are sorted by spelling length, not lexicon order.
        if (soFar && sim < soFar.confidence) continue;
        if (blocked(e)) continue;
        consider(e, 'fuzzy', sim);
      }
    }
  }

  return current();
}

/**
 * Find every replacement the lexicon implies for `text`. Result is sorted by
 * start offset and non-overlapping; longest span wins, earlier start on ties.
 */
export function findReplacements(text: string, index: MatcherIndex, opts: NormalizeOptions = {}): Replacement[] {
  if (text.length === 0 || index.lexicon.terms.length === 0) return [];
  const resolved = {
    minConfidence: clamp01(opts.minConfidence ?? index.minConfidence),
    phonetic: opts.phonetic ?? index.phonetic,
    fuzzy: opts.fuzzy ?? index.fuzzy,
    skipCode: opts.skipCode ?? index.skipCode,
  };

  const tokens = tokenize(text, resolved.skipCode);
  const externalTokens = [opts.context?.recentText, opts.context?.bundleId]
    .map((value) => value ? tokenize(value, false) : []);
  const candidates: Candidate[] = [];

  // Every gated term's context items, folded and tokenised once for the whole
  // text (the empty map is the common case: `contexts.get` is the only cost).
  const contexts = new Map<number, string[][]>();
  index.lexicon.terms.forEach((term, termIndex) => {
    if (term.context === undefined || term.context.length === 0) return;
    const items = term.context
      .map((item) => foldLower(collapseWhitespace(item)).split(' ').filter((t) => t.length > 0))
      .filter((item) => item.length > 0);
    if (items.length > 0) contexts.set(termIndex, items);
  });

  const shouldStop = opts.shouldStop;
  for (let i = 0; i < tokens.length; i++) {
    if (i > 0 && shouldStop?.()) break;
    if (tokens[i].skipped) continue;
    // Every window starting here shares this left edge, so one check covers them all.
    if (GLUE_BEFORE.has(text.charAt(tokens[i].start - 1))) continue;
    for (let n = 1; n <= index.maxWindow; n++) {
      const j = i + n - 1;
      if (j >= tokens.length) break;
      const last = tokens[j];
      if (last.skipped) break;
      if (n > 1 && !tokens[j - 1].joinsNext) break;

      const full = makeView(text, tokens, i, j, false, index.protectedWords);
      const scope: MatchScope = { tokens, externalTokens, from: i, to: j, contexts };
      let best = gluedAfter(text, full.end) ? undefined : findBest(full, index, resolved, scope);

      // A trailing possessive ("ashler ai's") is almost never part of the
      // term: when the view without it matches the same term, or matches at
      // least as confidently, keep the 's in the text and replace only the base.
      if (last.baseEnd < last.end) {
        const alt = makeView(text, tokens, i, j, true, index.protectedWords);
        const bestAlt = gluedAfter(text, alt.end) ? undefined : findBest(alt, index, resolved, scope);
        if (bestAlt && (!best || bestAlt.termIndex === best.termIndex || bestAlt.confidence >= best.confidence)) best = bestAlt;
      }
      // A plural ("jots", "ollamas", "key pee eyes"): when the window minus its
      // final "s" reads as a term, replace the base and leave the "s" in the
      // text, so "ollamas" becomes "Ollamas" and not "Ollama". Taken when the
      // stripped window is an exact alias hit nothing else claimed, or the same
      // term at higher confidence. See PLURAL_RE.
      if (PLURAL_RE.test(last.text) && last.base === last.text && !(best && best.reason === 'alias')) {
        const stripped = last.text.slice(0, -1);
        // Only the window's own tokens: copying every token before it made a
        // long prompt quadratic in its plurals.
        const swapped = tokens.slice(i, j);
        swapped.push({ ...last, text: stripped, base: stripped, textLower: last.textLower.slice(0, -1), baseLower: last.baseLower.slice(0, -1), end: last.end - 1, baseEnd: last.end - 1 });
        const view = makeView(text, swapped, 0, j - i, false, index.protectedWords);
        const bestPl = gluedAfter(text, view.end) ? undefined : findBest(view, index, resolved, scope);
        if (bestPl && (best ? bestPl.termIndex === best.termIndex && bestPl.confidence > best.confidence : bestPl.reason === 'alias')) best = bestPl;
      }
      if (best) candidates.push(best);
    }
  }

  // Resolve overlaps. Exact alias hits are claimed first (longest span, then
  // earliest start); inexact candidates only get what is left, so a phonetic
  // window that merely swallows a neighbouring word can never beat the exact
  // hit it contains.
  candidates.sort((a, b) => {
    const ta = a.reason === 'alias' ? 0 : 1;
    const tb = b.reason === 'alias' ? 0 : 1;
    if (ta !== tb) return ta - tb;
    const la = a.end - a.start;
    const lb = b.end - b.start;
    if (la !== lb) return lb - la;
    if (a.start !== b.start) return a.start - b.start;
    if (a.confidence !== b.confidence) return b.confidence - a.confidence;
    return REASON_RANK[a.reason] - REASON_RANK[b.reason];
  });

  // Which characters an accepted candidate already covers. Testing each
  // candidate against every accepted one was quadratic in the number of hits,
  // and ran after shouldStop had ended the scan, so a long paste full of
  // aliases held the thread for seconds past any time budget. A candidate
  // spans one window of tokens, so marking its characters stays linear.
  const claimed = new Uint8Array(text.length);
  const accepted: Candidate[] = [];
  for (const c of candidates) {
    let overlaps = false;
    for (let k = c.start; k < c.end; k++) {
      if (claimed[k] === 1) {
        overlaps = true;
        break;
      }
    }
    if (overlaps) continue;
    claimed.fill(1, c.start, c.end);
    accepted.push(c);
  }
  accepted.sort((a, b) => a.start - b.start);

  // Last, because it reasons about the whole rewrite rather than any one window:
  // refuse the rewrites that would turn a sentence distinguishing two spellings
  // into the same spelling twice. See matcher/enumeration.ts.
  const surviving = declineCollapsedMentions(
    text,
    accepted.filter((c) => !c.noop),
  );

  return surviving.map(({ termIndex: _termIndex, noop: _noop, ...rest }) => absorbInitialismPeriod(text, rest));
}

/** A span ending in a dotted initialism: "A.I", "Ashler A.I", "U.S". */
const ENDS_IN_INITIALISM = /(?:^|[^\p{L}\p{N}])(?:\p{L}\.)+\p{L}$/u;
/** What follows a period that ends a sentence: nothing, a line break, a capital, or a closing quote. */
const SENTENCE_FOLLOWS = /^(?:\s*$|\s*\n|\s+[\p{Lu}\p{N}"“'‘(\[]|["”'’])/u;

/**
 * The tokenizer trims a trailing period, so "Ashler A.I. today" matched
 * "Ashler A.I" and left the abbreviation's own period behind: "Ashlr.AI. today".
 * When the span ends in a dotted initialism and a period follows it, that period
 * belongs to the initialism and goes with it, unless it also ends the sentence
 * ("... at Ashler A.I. Then"), where it stays as the full stop. A canonical that
 * itself ends in a period always takes it, so nothing is doubled.
 */
function absorbInitialismPeriod(text: string, r: Replacement): Replacement {
  if (text.charAt(r.end) !== '.' || text.charAt(r.end + 1) === '.') return r;
  if (!ENDS_IN_INITIALISM.test(r.original)) return r;
  if (!r.replacement.endsWith('.') && SENTENCE_FOLLOWS.test(text.slice(r.end + 1))) return r;
  return { ...r, end: r.end + 1, original: r.original + '.' };
}

function clamp01(n: number): number {
  if (Number.isNaN(n)) return DEFAULT_MIN_CONFIDENCE;
  return Math.min(1, Math.max(0, n));
}
