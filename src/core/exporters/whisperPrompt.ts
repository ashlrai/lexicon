/**
 * Whisper `initial_prompt`: a single line of comma-separated proper nouns.
 * Whisper biases toward spellings it sees in the prompt, so we list canonicals
 * only (never aliases). Capped at opts.limit ?? 100 names, and at what fits in
 * the part of the prompt Whisper reads (below); extra terms are dropped, the
 * least important first, with a note naming them.
 *
 * Whisper keeps only the last 224 tokens of a prompt (openai-whisper slices
 * `prompt_tokens[-(n_text_ctx // 2 - 1):]`, 223 tokens; whisper.cpp keeps
 * `n_text_ctx / 2`; OpenAI's transcription docs say 224). The names are
 * written most important first, so a line over that window lost exactly the
 * names that mattered most. The tokenizer (a byte-level BPE) is not bundled,
 * so the cap uses `estimateWhisperTokens`, a deliberately high offline
 * estimate, and keeps names, most important first, only while the whole line
 * stays within WHISPER_PROMPT_TOKEN_BUDGET.
 *
 * Neither Whisper nor OpenAI's prompting guide defines a separator for the
 * list, so a canonical holding a comma (`Crosby, Stills & Nash`) could not be
 * told from two names in the line. Such a name, or one starting with a double
 * quote, is written in double quotes with inner quotes doubled
 * (`listItem`, the CSV style `joinAliasList` uses for `, ` lists), and its
 * quotes count toward the token window. Every other name is written as is.
 */
import type { ExportOptions, Lexicon } from '../types.js';
import { canonicalList, listItem, quotedNames, sortByImportance } from './shared.js';
import type { ExportSink } from './shared.js';
import { collapseWhitespace } from '../../util/text.js';

export const WHISPER_PROMPT_DEFAULT_LIMIT = 100;

/** The prompt tokens Whisper reads: openai-whisper's 223 (`448 / 2 - 1`), the smallest of the implementations. */
export const WHISPER_PROMPT_TOKEN_BUDGET = 223;

/**
 * UTF-8 byte counter without `Buffer`: the site demo bundles this file for
 * the browser (scripts/build-site.mjs), where `Buffer` is not defined.
 * `TextEncoder` is a global in Node 11+ and every browser, and encodes a
 * lone surrogate as U+FFFD just as `Buffer.byteLength` does, so the estimate
 * is unchanged.
 */
const utf8 = new TextEncoder();

/**
 * A high estimate of the Whisper (GPT-2 style byte-level BPE) tokens in
 * `text`, made offline without the vocabulary: a run of ASCII letters counts
 * one token per two letters, rounded up (English words are usually one token
 * and proper nouns about three letters a token); each digit, each ASCII
 * punctuation mark and each space not followed by a word one token; each
 * character outside ASCII one token per UTF-8 byte (byte-level BPE never needs
 * more). Not exact: a run of rare letters can take one token per letter. It
 * errs high so a line it lets through fits the window.
 */
export function estimateWhisperTokens(text: string): number {
  let tokens = 0;
  for (const m of text.matchAll(/ ?[A-Za-z]+|[0-9]|[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]| |[^\x00-\x7f]/gu)) {
    const piece = m[0];
    if (/[A-Za-z]/.test(piece)) tokens += Math.ceil(piece.trimStart().length / 2);
    else if (/[^\x00-\x7f]/u.test(piece)) tokens += utf8.encode(piece).length;
    else tokens += 1;
  }
  return tokens;
}

export function exportWhisperPrompt(lexicon: Lexicon, opts: ExportOptions = {}, sink?: ExportSink): string {
  const limit = Math.max(0, opts.limit ?? WHISPER_PROMPT_DEFAULT_LIMIT);
  // Whitespace collapsed, then each name once: canonicals that differ only
  // in whitespace (`Ashlr  AI`, a no-break space) each spent prompt tokens on
  // the same name, and each took a place under the cap.
  const all: string[] = [];
  const seen = new Set<string>();
  const repeats: string[] = [];
  const ordered = sortByImportance(lexicon.terms);
  const preferred = opts.preferredWhisperCanonicals;
  const fitPreferred = Boolean(preferred?.size);
  const ranked = preferred?.size
    ? [...ordered.filter((term) => preferred.has(term.canonical)), ...ordered.filter((term) => !preferred.has(term.canonical))]
    : ordered;
  for (const { canonical } of canonicalList(ranked)) {
    const name = collapseWhitespace(canonical);
    if (!name) continue;
    if (seen.has(name)) {
      repeats.push(canonical);
      continue;
    }
    seen.add(name);
    all.push(name);
  }
  // The standalone export retains the historical candidate cap and prefix.
  // Voice instead counts fitted names so oversized project hints cannot push
  // every usable global name out before it is considered.
  const names = fitPreferred ? all : all.slice(0, limit);
  const pastDefault = opts.limit === undefined && !fitPreferred ? all.slice(names.length) : [];
  const kept: string[] = [];
  const dropped: string[] = [];
  let used = 0;
  for (const [i, name] of names.entries()) {
    if (fitPreferred && kept.length >= limit) {
      if (opts.limit === undefined) pastDefault.push(...names.slice(i));
      break;
    }
    // `, ` before every name but the first: the comma is a token, the space joins the word.
    const cost = estimateWhisperTokens(kept.length > 0 ? `, ${listItem(name)}` : listItem(name));
    if ((fitPreferred || dropped.length === 0) && used + cost <= WHISPER_PROMPT_TOKEN_BUDGET) {
      kept.push(name);
      used += cost;
    } else {
      dropped.push(name);
    }
  }
  if (repeats.length > 0) {
    sink?.notes.push(
      `left out ${repeats.length} name${repeats.length === 1 ? '' : 's'} that read as one already listed once whitespace is collapsed: ${quotedNames(repeats)}`,
    );
  }
  if (pastDefault.length > 0) {
    sink?.notes.push(
      `left out ${pastDefault.length} name${pastDefault.length === 1 ? '' : 's'} past the ${WHISPER_PROMPT_DEFAULT_LIMIT} a prompt holds by default (the most used kept): ${quotedNames(pastDefault)}`,
    );
  }
  if (dropped.length > 0) {
    sink?.notes.push(
      `left out ${dropped.length} name${dropped.length === 1 ? '' : 's'} past the ${WHISPER_PROMPT_TOKEN_BUDGET} prompt tokens Whisper reads (an offline estimate): ${quotedNames(dropped)}`,
    );
  }
  if (sink) sink.names = kept.length;
  return kept.map(listItem).join(', ');
}
