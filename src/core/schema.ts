/**
 * zod v4 schemas mirroring types.ts, plus a tolerant parser with readable errors.
 *
 * Parsing is deliberately lenient about *shape* (unknown keys are stripped,
 * `version` defaults to 1, aliases are trimmed and empties dropped) but strict
 * about *values* (canonical must be non-empty, minConfidence in 0..1, ...).
 * Lexicon files are hand-edited YAML; being forgiving about extra keys keeps
 * a stray field from bricking the whole hook.
 *
 * Hardening: lexicon content ends up in model context (hook additionalContext,
 * lexicon://me) and is untrusted input even when the file is trusted, because
 * of typos, merges and copy-paste. So every free-text field is length-capped
 * and must not contain control characters, and invisible characters that are
 * used to hide instructions (zero-width, bidi overrides, BOM) are stripped
 * rather than rejected. See SECURITY.md.
 *
 * The string rules themselves live in sanitize.ts: callers that only sanitize
 * (the CLI's io and trust modules) load that file without pulling zod in.
 */
import * as z from 'zod';
import { LIMITS } from './caps.js';
import { TERM_CATEGORIES, TERM_SCOPES, TERM_SOURCES, emptyLexicon } from './types.js';
import type { Lexicon } from './types.js';
import { isRecord } from '../util/record.js';
import {
  findUnencodableChar,
  hasControlChars,
  showTermName,
  stripInvisible,
  unencodableMessage,
} from './sanitize.js';
import { plural } from '../util/text.js';

export { LIMITS } from './caps.js';
export { emptyLexicon } from './types.js';
export * from './sanitize.js';

/** A trimmed string with invisible characters removed, no control characters, at most `max` chars. */
function SafeString(max: number) {
  return z
    .string()
    .transform((s) => stripInvisible(s).trim())
    .pipe(
      z
        .string()
        .max(max, `must be at most ${max} characters`)
        .refine((s) => !hasControlChars(s), 'must not contain control characters or newlines'),
    );
}

function NonEmptyWord() {
  return z
    .string()
    .transform((s) => stripInvisible(s).trim())
    .pipe(
      z
        .string()
        .min(1, 'must not be empty')
        .max(LIMITS.word, `must be at most ${LIMITS.word} characters`)
        .refine((s) => !hasControlChars(s), 'must not contain control characters or newlines'),
    );
}

/**
 * A list of strings: invisible chars stripped, trimmed, empties removed, then
 * each entry validated as a word and the list capped.
 */
function WordList(maxItems: number, what: string) {
  return CleanWordList(z.array(z.string()).default([]), maxItems, what);
}

/**
 * An optional word list (`never`, `protectedWords`, `packs`): absent stays
 * absent. It used to share WordList's `.default([])`, so every term read from
 * a file came back with `never: []` while a term `addTerm` had just written
 * had no `never` key, and list/learn/add --json and the MCP results showed
 * the two shapes side by side.
 */
function OptionalWordList(maxItems: number, what: string, checkUnencodable = false) {
  return CleanWordList(z.array(z.string()), maxItems, what, checkUnencodable).optional();
}

/**
 * `checkUnencodable` refuses U+FFFE, U+FFFF and unpaired surrogates per
 * entry; a term's lists leave it off because `buildTerm` checks them with
 * the term's name in the message.
 */
function CleanWordList<T extends z.ZodType<string[] | undefined, unknown>>(list: T, maxItems: number, what: string, checkUnencodable = false) {
  const word = z
    .string()
    .max(LIMITS.word, `must be at most ${LIMITS.word} characters`)
    .refine((s) => !hasControlChars(s), 'must not contain control characters or newlines');
  return list
    .transform((list) => (list ?? []).map((s) => stripInvisible(s).trim()).filter((s) => s.length > 0))
    .pipe(
      z
        .array(
          checkUnencodable
            ? word.superRefine((s, ctx) => {
                const found = findUnencodableChar(s);
                if (found) ctx.addIssue({ code: 'custom', message: unencodableMessage(found) });
              })
            : word,
        )
        .max(maxItems, `at most ${maxItems} ${what}`),
    );
}

/** The free-text fields of a term `buildTerm` checks for unencodable characters. */
const TERM_TEXT_FIELDS = ['canonical', 'aliases', 'never', 'context', 'phonetic', 'notes', 'createdAt'] as const;

/**
 * Refuse U+FFFE, U+FFFF and unpaired surrogates in any of a term's free-text
 * fields, at that field's path, naming the term. A term-level check rather
 * than a field-level one so the message can say which term: a path such as
 * `terms[812].aliases[3]` alone left a hand editor counting entries.
 */
function refuseUnencodable(term: Record<string, unknown>, ctx: z.RefinementCtx): void {
  const name = typeof term.canonical === 'string' ? showTermName(term.canonical) : '';
  for (const field of TERM_TEXT_FIELDS) {
    const value = term[field];
    const entries: Array<[string, (string | number)[]]> = Array.isArray(value)
      ? value.map((v: unknown, i) => [String(v), [field, i]])
      : typeof value === 'string'
        ? [[value, [field]]]
        : [];
    for (const [text, at] of entries) {
      const found = findUnencodableChar(text);
      if (found) ctx.addIssue({ code: 'custom', path: at, message: `${unencodableMessage(found)} in term "${name}"` });
    }
  }
}

/**
 * The schemas are built on first use rather than at import. Constructing them
 * is the costliest thing this module does (10 to 20 ms in a cold process), and
 * the prompt hook, which reads its lexicon from parse-cache.json, usually never
 * validates anything. The exported constants below still exist for every other
 * caller; they are marked pure so a bundle that never reads them (the hook)
 * drops them and keeps only the lazy path through `parseLexicon`.
 */
interface Schemas {
  category: ReturnType<typeof buildCategory>;
  scope: ReturnType<typeof buildScope>;
  source: ReturnType<typeof buildSource>;
  term: ReturnType<typeof buildTerm>;
  settings: ReturnType<typeof buildSettings>;
  lexicon: ReturnType<typeof buildLexicon>;
}

const buildCategory = () => z.enum(TERM_CATEGORIES);
const buildScope = () => z.enum(TERM_SCOPES);
const buildSource = () => z.enum(TERM_SOURCES);

/**
 * Drop every key of `raw` that is not in `keep` and holds null, so a key left
 * empty in hand-edited YAML (`terms:`, `aliases:`, `never:`, `settings:`
 * with nothing after them, which YAML reads as null) parses as if it were
 * left out: `aliases` and `terms` come back `[]`, the optional ones stay
 * absent, as round 72's shapes have them. Without this one emptied line
 * failed the whole file ("expected array, received null") and with it every
 * command, tool and prompt. `keep` names the required keys, whose null is
 * still an error (a term with `canonical:` empty is not a term). A null
 * entry inside a list is still an error too.
 */
function nullKeysAsAbsent(keep: readonly string[]): (raw: unknown) => unknown {
  return (raw) => {
    if (!isRecord(raw)) return raw;
    let out: Record<string, unknown> | undefined;
    for (const [key, value] of Object.entries(raw)) {
      if (value !== null || keep.includes(key)) continue;
      out ??= { ...raw };
      delete out[key];
    }
    return out ?? raw;
  };
}

function buildTerm(category: ReturnType<typeof buildCategory>, scope: ReturnType<typeof buildScope>, source: ReturnType<typeof buildSource>) {
  return z.preprocess(nullKeysAsAbsent(['canonical']), z.object({
    canonical: NonEmptyWord(),
    aliases: WordList(LIMITS.aliases, 'aliases per term'),
    phonetic: SafeString(LIMITS.text).optional(),
    category: category.optional(),
    caseSensitive: z.boolean().optional(),
    scope: scope.optional(),
    source: source.optional(),
    notes: SafeString(LIMITS.text).optional(),
    // Not shown to models, but it round-trips through the file: same sanitising as the other strings.
    createdAt: SafeString(64).optional(),
    // Still accepted on the way in, and still written back out, because project
    // lexicons committed before hits moved to the per-user sidecar carry it and
    // rewriting somebody's tracked file to drop a field is not this parser's
    // call. Only `writeLexiconFile` decides what a project file may gain: see
    // `pinProjectHits` in store.ts.
    hits: z.number().int().nonnegative().optional(),
    never: OptionalWordList(LIMITS.aliases, 'never words per term'),
    context: OptionalWordList(LIMITS.aliases, 'context words per term'),
  }).superRefine(refuseUnencodable));
}

function buildSettings() {
  return z.preprocess(nullKeysAsAbsent([]), z.object({
    minConfidence: z.number().min(0).max(1).optional(),
    phonetic: z.boolean().optional(),
    fuzzy: z.boolean().optional(),
    protectedWords: OptionalWordList(LIMITS.protectedWords, 'protected words', true),
    skipCode: z.boolean().optional(),
    packs: OptionalWordList(LIMITS.aliases, 'packs', true),
  }));
}

function buildLexicon(term: ReturnType<typeof buildTerm>, settings: ReturnType<typeof buildSettings>) {
  return z.preprocess(
    nullKeysAsAbsent([]),
    z.object({
      version: z.literal(1).default(1),
      terms: z.array(term).max(LIMITS.terms, `at most ${LIMITS.terms} terms`).default([]),
      settings: settings.optional(),
    }),
  );
}

let built: Schemas | undefined;

function schemas(): Schemas {
  if (built) return built;
  const category = buildCategory();
  const scope = buildScope();
  const source = buildSource();
  const term = buildTerm(category, scope, source);
  const settings = buildSettings();
  built = { category, scope, source, term, settings, lexicon: buildLexicon(term, settings) };
  return built;
}

export const TermCategorySchema = /* @__PURE__ */ (() => schemas().category)();

export const TermScopeSchema = /* @__PURE__ */ (() => schemas().scope)();

export const TermSourceSchema = /* @__PURE__ */ (() => schemas().source)();

export const TermSchema = /* @__PURE__ */ (() => schemas().term)();

export const LexiconSettingsSchema = /* @__PURE__ */ (() => schemas().settings)();

export const LexiconSchema = /* @__PURE__ */ (() => schemas().lexicon)();

/** Render a zod path like `terms[2].aliases[0]`. */
function formatPath(path: ReadonlyArray<PropertyKey>): string {
  if (path.length === 0) return '(root)';
  let out = '';
  for (const seg of path) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else out += out.length === 0 ? String(seg) : `.${String(seg)}`;
  }
  return out;
}

/** The fields of a zod issue `describeIssue` reads (zod 4's `$ZodIssue`, structurally). */
interface IssueLike {
  readonly code: string;
  readonly path: ReadonlyArray<PropertyKey>;
  readonly message: string;
  readonly expected?: unknown;
  readonly values?: ReadonlyArray<unknown>;
  readonly origin?: unknown;
  readonly maximum?: unknown;
  readonly minimum?: unknown;
}

/** The value at `path` in the raw (pre-parse) input, or undefined when absent. */
function valueAt(raw: unknown, path: ReadonlyArray<PropertyKey>): unknown {
  let at: unknown = raw;
  for (const seg of path) {
    if (at === null || typeof at !== 'object') return undefined;
    at = (at as Record<PropertyKey, unknown>)[seg];
  }
  return at;
}

/** How YAML read the value, in the words of someone hand-editing the file. */
function yamlKind(value: unknown): string {
  if (value === null) return 'empty (YAML reads ~, null or nothing after the colon as no value)';
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'number') return 'a number';
  if (typeof value === 'boolean') return 'true/false (YAML reads unquoted true and false that way)';
  if (typeof value === 'object') return 'a mapping of fields';
  return `a ${typeof value}`;
}

/**
 * One problem of a hand-edited lexicon file, as what is wrong and how to
 * write it. Zod's defaults (`Invalid input: expected array, received string`)
 * named the types but not the YAML mistake behind them (an unquoted 2024 or
 * true, one alias where a list belongs, a term written as a plain word)
 * or the line that fixes it. Messages this schema sets itself (`must not be
 * empty`, the length caps, the unencodable characters) pass through as they
 * are. Only the kind of value is described, never the value: a project
 * `.lexicon.yaml` is untrusted text an agent may read.
 */
function describeIssue(issue: IssueLike, raw: unknown): string {
  const field = [...issue.path].reverse().find((seg): seg is string => typeof seg === 'string') ?? '';
  const inList = typeof issue.path.at(-1) === 'number';
  if (issue.code === 'invalid_type') {
    const value = valueAt(raw, issue.path);
    if (value === undefined) {
      return field === 'canonical'
        ? 'is missing: every term needs the spelling you want written, e.g. "- canonical: Ashlr.AI"'
        : 'is missing';
    }
    const was = yamlKind(value);
    switch (issue.expected) {
      case 'string':
        if (value === null) {
          if (field === 'canonical') return `is ${was}: write the spelling you want written, e.g. "- canonical: Ashlr.AI"`;
          return `is ${was}: write the word${inList ? ', or remove the empty "- " entry' : ', or remove the line'}`;
        }
        // A term cannot drop its canonical, so only other fields get "remove the line".
        return `is ${was}, not text: put the word in quotes, e.g. "2024" or "true"${inList || field === 'canonical' ? '' : ', or remove the line'}`;
      case 'array':
        return field === 'terms'
          ? `is ${was}, not a list: start every term with "- ", e.g. "  - canonical: Ashlr.AI"`
          : `is ${was}, not a list: write ${field}: [first, second]`;
      case 'object':
        return field === 'terms'
          ? `is ${was}, not a term: write each term as "- canonical: <spelling>", with its aliases on the next line ("  aliases: [...]")`
          : `is ${was}, not a mapping of fields`;
      case 'boolean':
        return `is ${was}: it must be true or false, without quotes`;
      case 'number':
        return field === 'minConfidence'
          ? `is ${was}: it must be a number from 0 to 1, without quotes, e.g. minConfidence: 0.8`
          : `is ${was}: it must be a number, without quotes`;
      case 'int':
        return 'must be a whole number';
      default:
        return issue.message;
    }
  }
  if (issue.code === 'invalid_value' && Array.isArray(issue.values) && issue.values.length > 0) {
    const options = issue.values.map(String);
    return `must be one of: ${options.join(', ')} (e.g. ${field || 'value'}: ${options[0]})`;
  }
  // Only the defaults ("Too big: expected number to be <=1"); the length and
  // count caps carry their own wording.
  if ((issue.code === 'too_big' || issue.code === 'too_small') && issue.origin === 'number' && /^Too (big|small):/.test(issue.message)) {
    if (field === 'minConfidence') return 'must be a number from 0 to 1, e.g. minConfidence: 0.8';
    if (issue.code === 'too_small' && issue.minimum === 0) return 'must be 0 or more';
    const bound = issue.code === 'too_big' ? issue.maximum : issue.minimum;
    return `must be ${issue.code === 'too_big' ? 'at most' : 'at least'} ${String(bound)}`;
  }
  return issue.message;
}

/**
 * Problems `parseLexicon` lists before it counts the rest. A file with
 * thousands of bad entries made a message of hundreds of kilobytes, which
 * every CLI command printed and every MCP tool, resource and prompt returned
 * to the agent.
 */
export const MAX_LISTED_ISSUES = 20;

/** The top-level keys a lexicon file has. */
const LEXICON_KEYS: readonly string[] = ['version', 'terms', 'settings'];

/**
 * Parse an unknown value (typically YAML/JSON output) into a Lexicon.
 * Throws an Error whose message lists the problems with their field paths
 * (the first MAX_LISTED_ISSUES, then a count of the rest), e.g.
 *
 *   Invalid lexicon:
 *     - terms[0].canonical: must not be empty
 *     - settings.minConfidence: must be a number from 0 to 1, e.g. minConfidence: 0.8
 */
export function parseLexicon(raw: unknown): Lexicon {
  if (raw === null || raw === undefined) {
    // An empty YAML file parses to null; treat it as an empty lexicon.
    return emptyLexicon();
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    // A bare list used to surface zod's "(root): expected object, received array".
    throw new Error(
      `Invalid lexicon: expected an object, received ${Array.isArray(raw) ? 'array' : typeof raw}; ` +
        'the file must be a mapping that starts with "version: 1" and holds a "terms:" list (one "- canonical: ..." entry per term)',
    );
  }
  // `version: Invalid input: expected 1` left the user to guess whether the
  // file or this install was wrong. A higher number means a newer lexicon
  // wrote it; anything else is a typo.
  const version = (raw as { version?: unknown }).version;
  if (version !== undefined && version !== 1) {
    // Only a number is echoed: a project .lexicon.yaml is untrusted text that an agent may read.
    const shown = typeof version === 'number' ? String(version) : `of type ${typeof version}`;
    throw new Error(
      `Invalid lexicon:\n  - version: ${shown} is not supported (this lexicon reads version 1); ` +
        'if a newer lexicon wrote this file, upgrade with: npm install -g @ashlr/lexicon@latest, otherwise set it to version: 1',
    );
  }
  // A misspelt `terms:` (`term:`, `Terms:`, `words:`) used to be stripped as an
  // unknown key: the file read as an empty lexicon with no hint, and the next
  // `lexicon add` rewrote it without the user's list. Refuse that shape. A
  // file that has `terms` (even empty) keeps the lenient reading of extra keys.
  const stray = !('terms' in raw) ? Object.keys(raw).find((key) => !LEXICON_KEYS.includes(key)) : undefined;
  if (stray !== undefined) {
    // The key is file text (a project .lexicon.yaml is untrusted): echo only a plain word.
    const shown = /^[\w.-]{1,40}$/.test(stray) ? `"${stray}"` : 'a key';
    throw new Error(
      `Invalid lexicon:\n  - ${shown}: is not a lexicon key and the file has no "terms:" list, so it would read as empty and the next write would drop it; ` +
        'if it is your term list, rename it to terms:',
    );
  }
  const result = schemas().lexicon.safeParse(raw);
  if (!result.success) {
    const { issues } = result.error;
    const lines = issues.slice(0, MAX_LISTED_ISSUES).map((issue) => `  - ${formatPath(issue.path)}: ${describeIssue(issue, raw)}`);
    const rest = issues.length - MAX_LISTED_ISSUES;
    if (rest > 0) lines.push(`  - ... and ${plural(rest, 'more problem')} like these`);
    throw new Error(`Invalid lexicon:\n${lines.join('\n')}`);
  }
  const lexicon: Lexicon = result.data;
  return lexicon;
}
