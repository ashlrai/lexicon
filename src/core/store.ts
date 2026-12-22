/**
 * Lexicon storage: path resolution, YAML read/write, global+project merge and
 * the mutating helpers (addTerm / removeTerm / removeAlias / recordHits) used
 * by the MCP server, CLI and hooks.
 *
 * One rule shapes several functions here and is worth stating once. A global
 * lexicon is one person's file in their own config directory. A project
 * lexicon is a file a team commits, and the product recommends it as the way
 * to share vocabulary. `hits` is a per-user usage counter. The two do not mix:
 * a counter written into the shared file dirties the working tree on every
 * session, conflicts for every contributor who happens to say the word, and
 * publishes which words one maintainer dictates most. So hits are counted in
 * a per-user sidecar next to the global lexicon (`hits.json`, see below), no
 * lexicon file is ever written a counter it did not already carry, and
 * `loadLexicon` adds the two together so everything downstream still sees one
 * number. That holds for the global file too: the prompt hook counts on every
 * matching prompt, and rewriting (and backing up) the user's whole YAML file
 * for a counter cost more than the rest of the hook put together.
 */
import { promises as fs, existsSync, lstatSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Document, YAMLMap } from 'yaml';
import { findGitRoot } from '../util/repo-path.js';
import { PROJECT_FILE_NAME } from './caps.js';
import { assertNoBlankTermEntries, showTermEntry, stripInvisible } from './sanitize.js';
import type { MatcherIndex } from './matcher.js';
import { isTrusted, refreshTrust, trustProject, untrustedByPath } from './trust.js';
import { recalledParsedHash, rememberParsedBytes, rememberParsedHash, shareParsedHash } from './parsed-hash.js';
import type { TrustStatus } from './trust.js';
import { actionableError, errorCode, errorMessage, InputError, isEnoent } from '../util/errors.js';
import { blockingFile, findBlockingFile, withFileLock, writeFileAtomic } from '../util/atomic.js';
import type { FileLockOptions } from '../util/atomic.js';
import { isBoundedReadError, readBoundedRegularFile } from '../util/bounded-read.js';
import { isRecord } from '../util/record.js';
import { globalLexiconPath } from '../util/xdg.js';
import { canonicalPath } from '../util/repo-path.js';
import { dedupeCaseInsensitive, sameSpelling, spellingKey } from './spellings.js';
import { TERM_CATEGORIES, TERM_SCOPES, TERM_SOURCES, emptyLexicon } from './types.js';
import type {
  Lexicon,
  LexiconFile,
  LexiconSettings,
  LoadedLexicon,
  NormalizeResult,
  Term,
  TermScope,
} from './types.js';
import { formatJson, stripBom, yamlErrorLine } from '../util/text.js';
import { shellWord } from '../util/shell.js';

export interface StoreOptions {
  /** Directory to start the project-file walk-up from. Default process.cwd(). */
  cwd?: string;
  /** Explicit global lexicon path; overrides $LEXICON_PATH and XDG defaults. */
  globalPath?: string;
  /** Environment consulted for $LEXICON_PATH and $XDG_CONFIG_HOME. Default process.env. */
  env?: NodeJS.ProcessEnv;
  /** Home directory for the XDG fallback. Default os.homedir(). */
  home?: string;
  /**
   * Compute what a write would do without doing it (the CLI `--dry-run`).
   * Every read and check still runs -- the parse, the trust gate, the
   * never-alias clash -- and the result is what a real call would have
   * produced; only the persistence is skipped (the lexicon file, the trust
   * registry, the pending file, the registry state and cache, the hits
   * sidecars and the index refresh). A refused write (an untrusted project
   * file, a missing term) fails the dry run the same way, so a plan is
   * always something the real command could have done. Reads also leave parse
   * caches, cached failures and spill entries unchanged. Previews validate
   * their read snapshot without creating lock files or parent directories;
   * a subsequent real write still locks and revalidates current content.
   */
  dryRun?: boolean;
}

export interface LoadOptions extends StoreOptions {
  /**
   * Merge the project file even when it is not trusted (see core/trust.ts).
   * Default false: an untrusted or changed project file is reported via
   * `LoadedLexicon.skippedProject` and NOT merged.
   */
  includeUntrusted?: boolean;
  /**
   * Parse a project file the trust gate leaves out. Default true, so
   * `skippedProject.lexicon` holds its terms (learn and remove name the
   * skipped file when it claims a word). With `false` (the prompt hook) trust
   * is checked first, against the registry and the sha256 of the bytes read,
   * and an untrusted or changed file is never parsed: `skippedProject` then
   * carries its path with an empty lexicon. Ignored with `includeUntrusted`.
   */
  parseSkipped?: boolean;
  /**
   * When the global file changed since its parse was cached and is at least
   * STALE_GLOBAL_MIN_BYTES, use the cached parse of its previous text instead
   * of parsing it now, and set `globalStale` on the result. Default false.
   * For the prompt hook only: a 5000-term file took about 350 ms to parse and
   * 150 ms more to index, past the hook's 200 ms budget, so the hook serves
   * the previous version for that prompt and refreshes the caches in the
   * background. Bytes recorded as a parse failure still throw, and nothing is
   * written: the caller is expected to load again without it. The list items
   * the edit touched are parsed and validated on their own (checkLexiconEdit,
   * a few milliseconds); a problem there is `globalStaleProblem` on the result.
   */
  staleGlobal?: boolean;
  /**
   * Add this user's `hits.json` counts to `merged.terms[].hits`. Default true.
   * `false` skips reading that file and one pass over every term: for a caller
   * that only matches text (the UserPromptSubmit hook), since counts feed
   * orderings and `stats`, never the matcher or its index cache.
   */
  hydrateHits?: boolean;
}

export { PROJECT_FILE_NAME };

/**
 * Largest lexicon file we will parse. A project file comes from an arbitrary
 * repository; refusing huge files keeps a hostile repo from stalling the hook.
 */
export const MAX_LEXICON_BYTES = 2 * 1024 * 1024;

const HEADER_COMMENT = [
  'Lexicon: personal vocabulary for voice-to-agents.',
  'canonical: the spelling you want; aliases: what STT actually hears.',
  '',
  'Each term may also carry: phonetic (pronunciation hint), category',
  '(brand|person|product|acronym|identifier|place|other), notes (shown to the',
  'agent), never (words that must not be rewritten to this canonical).',
  'settings: minConfidence, phonetic, fuzzy, protectedWords, skipCode.',
].join('\n');

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * True when a `.lexicon.yaml` found by the walk may be announced as this
 * project's: on POSIX the entry (and, for a symlink, its target) must belong
 * to the current user or to root, the rule OpenSSH applies to its config files
 * and git (`safe.directory`) to repositories. Without a `.git` the walk goes
 * up to `/`, so a file another local account planted in `/tmp` or `/home`
 * was reported as "this repo has an untrusted .lexicon.yaml" to every user
 * working below it. Windows has no meaningful uid in `stat`, so every file is
 * accepted there, as before. A file that cannot be stat'ed is skipped.
 */
function ownedByUserOrRoot(candidate: string): boolean {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid === undefined) return true;
  try {
    const ok = (owner: number): boolean => owner === uid || owner === 0;
    return ok(lstatSync(candidate).uid) && ok(statSync(candidate).uid);
  } catch {
    return false;
  }
}

/**
 * Walk up from `start` to the first `.lexicon.yaml` owned by the current user
 * or root (see ownedByUserOrRoot; one owned by anyone else is passed over and
 * the walk goes on), stopping at the git root or the filesystem root.
 */
function findProjectFile(start: string): string | undefined {
  let dir = path.resolve(start);
  for (;;) {
    const candidate = path.join(dir, PROJECT_FILE_NAME);
    if (existsSync(candidate) && ownedByUserOrRoot(candidate)) return candidate;
    // The git root is the outermost directory we consider part of the project.
    if (existsSync(path.join(dir, '.git'))) return undefined;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * The resolved global lexicon path, without the `.lexicon.yaml` walk
 * `resolvePaths` also does. A caller after only `global` (the sidecar files
 * beside it: trust.json, hits.json, the pack registry) pays no directory scan.
 */
export function resolveGlobalPath(opts: StoreOptions = {}): string {
  const env = opts.env ?? process.env;
  return opts.globalPath || globalLexiconPath(env, opts.home ?? os.homedir());
}

export function resolvePaths(opts: StoreOptions = {}): { global: string; project?: string } {
  const project = findProjectFile(opts.cwd ?? process.cwd());
  const global = resolveGlobalPath(opts);
  return project ? { global, project } : { global };
}

/** Where a new project lexicon should be created for `cwd`: the git root if inside a repo, else cwd. */
export function defaultProjectPath(cwd: string = process.cwd()): string {
  return path.join(findGitRoot(cwd) ?? path.resolve(cwd), PROJECT_FILE_NAME);
}

// ---------------------------------------------------------------------------
// Read / write
// ---------------------------------------------------------------------------

/**
 * yaml and the zod schema load on first real parse, not at import: every read
 * goes through the parse caches first, so a warm `list`, `normalize` or prompt
 * never evaluates them (~1 MB of module code every command used to load).
 */
const yamlModule = () => import('yaml').then((mod) => mod.default ?? (mod as unknown as typeof import('yaml')));
const schemaModule = () => import('./schema.js');

export async function readLexiconFile(filePath: string, scope: TermScope): Promise<LexiconFile> {
  const read = await readLexiconText(filePath);
  if (read === undefined) return { path: filePath, scope, lexicon: emptyLexicon(), exists: false };
  const file = await parseLexiconText(read.text, filePath, scope);
  // The trust gate checks these bytes, not a second read (see parsed-hash.ts).
  if (scope === 'project') rememberParsedBytes(file, read.bytes);
  return file;
}

/**
 * The file's text and permission bits, or undefined when it does not exist.
 * Enforces MAX_LEXICON_BYTES on the bytes actually read, and reads only a
 * regular file: a repository's `.lexicon.yaml` may be a symlink to
 * `/dev/zero` or `/dev/stdin`, which a size check on `stat` cannot see (see
 * util/bounded-read.ts).
 */
async function readLexiconText(filePath: string): Promise<{ text: string; mode: number; bytes: Buffer } | undefined> {
  try {
    const { bytes, mode } = await readBoundedRegularFile(filePath, MAX_LEXICON_BYTES);
    return { text: bytes.toString('utf8'), mode, bytes };
  } catch (err) {
    if (isEnoent(err)) {
      // Windows answers a path under a regular file (`notes.txt\lexicon.yaml`)
      // with ENOENT, not ENOTDIR, so the lexicon read as missing and a write
      // later failed. Name the file in the way there as well.
      const inTheWay = await findBlockingFile(path.dirname(filePath));
      if (inTheWay === undefined) return undefined;
      throw Object.assign(new Error(`Cannot read lexicon at ${filePath}: ${inTheWay} is not a directory, so no lexicon file can be there`, { cause: err }), { code: 'ENOTDIR' });
    }
    if (isBoundedReadError(err)) {
      throw actionableError(
        err.reason === 'not-regular'
          ? `Refusing to read lexicon at ${filePath}: not a regular file`
          : `Refusing to read lexicon at ${filePath}: ${err.size ?? 'more than'} bytes exceeds the ${MAX_LEXICON_BYTES} byte limit`,
        err.reason === 'not-regular'
          ? 'point LEXICON_PATH at a regular YAML file (or unset it to use ~/.config/lexicon/lexicon.yaml), then check it with: lexicon doctor'
          : 'a lexicon this large is almost certainly the wrong file: check LEXICON_PATH, or trim the file, then check it with: lexicon doctor',
      );
    }
    throw await unreadableLexiconError(filePath, err);
  }
}

/**
 * A read that failed other than for a missing file, explained the way a lock
 * that cannot be created is: which lexicon, and why. A LEXICON_PATH under a
 * file (`~/notes.txt/lexicon.yaml`) reached list, stats, export and learn as
 * Node's bare `ENOTDIR: not a directory, stat '<path>'`. The errno `code` is
 * kept on the error.
 */
async function unreadableLexiconError(filePath: string, err: unknown): Promise<Error> {
  const code = errorCode(err);
  if (code === undefined) return err instanceof Error ? err : new Error(errorMessage(err));
  const detail =
    code === 'ENOTDIR'
      ? `${await blockingFile(path.dirname(filePath))} is not a directory, so no lexicon file can be there`
      : code === 'EACCES' || code === 'EPERM'
        ? `permission denied (${code})`
        : errorMessage(err);
  return Object.assign(new Error(`Cannot read lexicon at ${filePath}: ${detail}`, { cause: err }), { code });
}

/**
 * parseLexicon's message without its own "Invalid lexicon:" heading, which
 * the caller's "Invalid lexicon at <file>:" already says (it read
 * "Invalid lexicon at X: Invalid lexicon:"). One problem stays on the line;
 * several keep their list under a heading.
 */
function schemaProblems(message: string): string {
  const detail = message.replace(/^Invalid lexicon:\s*/, '');
  if (detail === message) return message;
  return detail.includes('\n') ? `these fields are wrong:\n  ${detail}` : detail.replace(/^- /, '');
}

async function parseLexiconText(text: string, filePath: string, scope: TermScope): Promise<LexiconFile> {
  const [{ parse: parseYaml }, { parseLexicon }] = await Promise.all([yamlModule(), schemaModule()]);
  let raw: unknown;
  try {
    // prettyErrors embeds up to ~80 characters of the offending source line,
    // verbatim, in the thrown message. A project .lexicon.yaml is untrusted
    // input that may be shown to an agent, so the reason is all we want: a
    // deliberate syntax error after a line of instructions must not become a
    // way to get that line quoted back into a model's context.
    raw = parseYaml(text, { prettyErrors: false });
  } catch (err) {
    throw new Error(`Failed to parse lexicon YAML at ${filePath}: ${yamlErrorLine(err, text)}${errorMessage(err)}`);
  }
  // An empty file is a valid, empty lexicon.
  if (raw === null || raw === undefined) {
    return { path: filePath, scope, lexicon: emptyLexicon(), exists: true };
  }
  let lexicon: Lexicon;
  try {
    lexicon = parseLexicon(raw);
  } catch (err) {
    throw new Error(`Invalid lexicon at ${filePath}: ${schemaProblems(errorMessage(err))}`);
  }
  return { path: filePath, scope, lexicon, exists: true };
}

/**
 * The parsed global lexicon, kept beside it (`parse-cache.json`) together
 * with the exact YAML text it came from.
 *
 * The prompt hook loads the lexicon on every prompt, and parsing the YAML of a
 * lexicon with the starter packs installed was the largest single cost left in
 * it (tens of milliseconds against a 200 ms budget). An entry whose `text` is
 * the file's current text, character for character, is reused; anything else
 * (a hand edit, another writer, a corrupt or foreign cache) falls through to
 * the real parse, which then refreshes the entry. Comparing the text instead
 * of a hash of it is exact and keeps `node:crypto`, whose load alone cost the
 * hook about as much as the comparison saves, off the prompt path. It is
 * written with the lexicon's own permission bits, since it holds the same
 * names, less any group or world write bit (`cacheWriteMode`), and a hit
 * narrows an entry the lexicon has since been chmod'd tighter than
 * (`narrowCacheMode`). An entry another account owns, or one any other
 * account can write, is never reused (`ownCacheSidecar`): it is parsed for
 * real and replaced.
 *
 * The cached lexicon is stored as the JSON text `parseLexicon` produced,
 * beside a checksum of that text (`sum`, FNV-1a; see `cacheChecksum`). An
 * entry whose text does not hash to its `sum` is a damaged or edited file and
 * is ignored. Version 2 entries re-ran the full schema validator on every
 * read instead, which cost a 2000-term lexicon about 30 ms per prompt to
 * re-check a value this module had already validated before writing it.
 *
 * `loadLexicon`'s read of the global file uses it, and so do the reads the
 * writers here make of the global file before they edit it (see
 * readLexiconFileForWrite), only once that file reaches
 * PARSE_CACHE_MIN_BYTES: a project file is someone else's and is cached
 * separately (PROJECT_PARSE_CACHE_FILE_NAME). A small global file is cached
 * too. It used to be left out (8 KB floor) on the theory that it parses in a
 * few milliseconds, but a fresh hook process pays for loading the YAML parser,
 * building the schema and validating on top of the parse: about 20 ms of a
 * 30 ms prompt for a two-term lexicon, against about 10 ms from the cache.
 */
export const PARSE_CACHE_FILE_NAME = 'parse-cache.json';

/** Smallest global lexicon (bytes of YAML) worth caching: shorter cannot hold a term. */
export const PARSE_CACHE_MIN_BYTES = 32;

/**
 * True when `text`, encoded as UTF-8, is at least PARSE_CACHE_MIN_BYTES. The
 * floor is documented in bytes; `text.length` counts UTF-16 code units, which
 * left a short lexicon of non-ASCII names (`東京` is 2 units, 6 bytes)
 * uncached. A text of that many code units is always that many bytes too
 * (no code unit encodes to fewer than one byte), so only a short text pays
 * for the byte count.
 */
function cacheableText(text: string): boolean {
  return text.length >= PARSE_CACHE_MIN_BYTES || Buffer.byteLength(text, 'utf8') >= PARSE_CACHE_MIN_BYTES;
}

/** A sidecar cache file as read: its text and the owner and permission bits of the file the text came from. */
interface CacheSidecar {
  text: string;
  mode: number;
  uid: number;
}

/**
 * Group and world write bits, which a sidecar cache is never written with and
 * never reused with: an entry any other account can write could hold any parse.
 */
const FOREIGN_WRITE_BITS = 0o022;

/**
 * Read the sidecar cache file at `p` (parse-cache.json, parse-failure.json)
 * with the owner and mode of the file actually read (fstat on the open
 * descriptor, so a file swapped in between a stat and the read cannot pass
 * for the one checked). Undefined when it is missing or unreadable. Never
 * throws.
 */
async function readCacheSidecar(p: string): Promise<CacheSidecar | undefined> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(p, 'r');
    const st = await handle.stat();
    if (!st.isFile()) return undefined;
    return { text: await handle.readFile('utf8'), mode: st.mode & 0o777, uid: st.uid };
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Whether a sidecar cache may be reused. On POSIX it must be owned by this
 * process's user and writable by no one else: a parse-cache.json another
 * local account created or can write in a shared global lexicon directory
 * would otherwise supply terms that are not in the lexicon (the checksum is a
 * corruption check, not a signature). Windows has no uid or POSIX mode bits
 * to check, and is left as it was.
 */
function ownCacheSidecar(sidecar: CacheSidecar): boolean {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return true;
  return sidecar.uid === process.getuid() && (sidecar.mode & FOREIGN_WRITE_BITS) === 0;
}

/**
 * The mode a sidecar cache of a lexicon with permission bits `lexiconMode`
 * is written with: the lexicon's own, without group or world write.
 */
function cacheWriteMode(lexiconMode: number): number {
  return lexiconMode & 0o777 & ~FOREIGN_WRITE_BITS;
}

/**
 * On a cache hit, take from the entry at `p` any permission bit the lexicon
 * no longer has. A hit writes nothing, so a lexicon chmod'd from 0644 to 0600
 * after it was cached kept its names readable by other local accounts in the
 * cache beside it until its text next changed. Only ever narrows: an entry
 * already tighter than the lexicon is left as it is. Best effort, never
 * throws; POSIX only (Windows has no mode bits to narrow).
 */
async function narrowCacheMode(p: string, sidecar: CacheSidecar, lexiconMode: number): Promise<void> {
  if (process.platform === 'win32') return;
  const narrowed = sidecar.mode & lexiconMode & 0o777;
  if (narrowed === sidecar.mode) return;
  await fs.chmod(p, narrowed).catch(() => undefined);
}

/**
 * Entry format. 1 was keyed by a sha256 of the text, 2 held the lexicon as an
 * object and re-validated it, 3 held a parse that gave every term `never: []`
 * (and settings `protectedWords: []`, `packs: []`), 4 held a parse made
 * before the schema refused U+FFFE, U+FFFF and unpaired surrogates; all are
 * simply reparsed and replaced.
 */
export const PARSE_CACHE_VERSION = 5;

/**
 * 32-bit FNV-1a of `text`'s UTF-16 code units, as 8 hex digits. A corruption
 * check for this module's own cache files, not a security boundary: who may
 * supply an entry is decided by the file's owner and mode (`ownCacheSidecar`),
 * not by this sum.
 */
export function cacheChecksum(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

const TERM_CATEGORY_SET: ReadonlySet<string> = new Set(TERM_CATEGORIES);
const TERM_SCOPE_SET: ReadonlySet<string> = new Set(TERM_SCOPES);
const TERM_SOURCE_SET: ReadonlySet<string> = new Set(TERM_SOURCES);

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) if (typeof value[i] !== 'string') return false;
  return true;
}

function isCachedTerm(value: unknown): value is Term {
  if (!isRecord(value)) return false;
  if (typeof value.canonical !== 'string' || value.canonical.length === 0 || !isStringArray(value.aliases)) return false;
  if (value.phonetic !== undefined && typeof value.phonetic !== 'string') return false;
  if (value.category !== undefined && (typeof value.category !== 'string' || !TERM_CATEGORY_SET.has(value.category))) return false;
  if (value.caseSensitive !== undefined && typeof value.caseSensitive !== 'boolean') return false;
  if (value.scope !== undefined && (typeof value.scope !== 'string' || !TERM_SCOPE_SET.has(value.scope))) return false;
  if (value.source !== undefined && (typeof value.source !== 'string' || !TERM_SOURCE_SET.has(value.source))) return false;
  if (value.notes !== undefined && typeof value.notes !== 'string') return false;
  if (value.createdAt !== undefined && typeof value.createdAt !== 'string') return false;
  if (value.hits !== undefined && (typeof value.hits !== 'number' || !Number.isInteger(value.hits) || value.hits < 0)) return false;
  if (value.never !== undefined && !isStringArray(value.never)) return false;
  if (value.context !== undefined && !isStringArray(value.context)) return false;
  return true;
}

function isCachedSettings(value: unknown): value is LexiconSettings {
  if (!isRecord(value)) return false;
  if (value.minConfidence !== undefined && (typeof value.minConfidence !== 'number' || !Number.isFinite(value.minConfidence) || value.minConfidence < 0 || value.minConfidence > 1)) return false;
  if (value.phonetic !== undefined && typeof value.phonetic !== 'boolean') return false;
  if (value.fuzzy !== undefined && typeof value.fuzzy !== 'boolean') return false;
  if (value.protectedWords !== undefined && !isStringArray(value.protectedWords)) return false;
  if (value.skipCode !== undefined && typeof value.skipCode !== 'boolean') return false;
  if (value.packs !== undefined && !isStringArray(value.packs)) return false;
  return true;
}

/**
 * Lightweight structural check for a JSON-parsed cache entry: confirms the
 * `Lexicon` shape without re-running the full Zod schema validator on the
 * prompt hook hot path.
 */
function isCachedLexicon(value: unknown): value is Lexicon {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.terms)) return false;
  if (value.settings !== undefined && !isCachedSettings(value.settings)) return false;
  for (let i = 0; i < value.terms.length; i++) if (!isCachedTerm(value.terms[i])) return false;
  return true;
}

/**
 * `readLexiconFile` for the writers in this module: a global file comes from
 * the parse cache when its text is the one cached (the same value the YAML
 * parse would give; see readGlobalLexiconCached), a project file is read and
 * parsed as before. A `lexicon add` on a 2000-term lexicon parsed the YAML
 * twice before writing (the read it edits and pinCommittedHits' look at what
 * is on disk), about half of its time. A miss is not written back: the write
 * that follows refreshes the entry anyway.
 */
function readLexiconFileForWrite(filePath: string, scope: TermScope): Promise<LexiconFile> {
  return scope === 'global' ? readGlobalLexiconCached(filePath, { writeBack: false }) : readLexiconFile(filePath, scope);
}

async function readGlobalLexiconCached(filePath: string, opts: { writeBack?: boolean } = {}): Promise<LexiconFile> {
  return (await readGlobalLexiconMaybeStale(filePath, opts)).file;
}

/**
 * readGlobalLexiconCached, and with `stale` the cached parse of the file's
 * previous text when its text changed since (see LoadOptions.staleGlobal):
 * `stale: true` on the result then says so. Bytes cached as a failure
 * (see PARSE_FAILURE_FILE_NAME) still throw.
 */
async function readGlobalLexiconMaybeStale(
  filePath: string,
  opts: { writeBack?: boolean; stale?: boolean } = {},
): Promise<{ file: LexiconFile; stale?: true; staleProblem?: string }> {
  // The cache files beside the lexicon are read with it, not after it: on a
  // warm run all three resolve together instead of paying one fs round-trip
  // at a time. A small or missing lexicon leaves them as cheap ENOs.
  const dir = path.dirname(filePath);
  const cachePath = path.join(dir, PARSE_CACHE_FILE_NAME);
  const failurePath = path.join(dir, PARSE_FAILURE_FILE_NAME);
  const cacheRead = readCacheSidecar(cachePath);
  const failureRead = readCacheSidecar(failurePath);
  const read = await readLexiconText(filePath);
  if (read === undefined) return { file: { path: filePath, scope: 'global', lexicon: emptyLexicon(), exists: false } };
  if (!cacheableText(read.text)) return { file: await parseLexiconText(read.text, filePath, 'global') };
  const key = path.resolve(filePath);
  let previous: Lexicon | undefined;
  let previousText = '';
  try {
    const sidecar = await cacheRead;
    const own = sidecar !== undefined && ownCacheSidecar(sidecar) ? sidecar : undefined;
    const cached: unknown = own === undefined ? undefined : JSON.parse(own.text);
    if (
      own !== undefined &&
      isRecord(cached) &&
      cached.version === PARSE_CACHE_VERSION &&
      cached.path === key &&
      typeof cached.text === 'string' &&
      typeof cached.lexicon === 'string' &&
      cached.sum === cacheChecksum(cached.lexicon)
    ) {
      const lexicon: unknown = JSON.parse(cached.lexicon);
      if (isCachedLexicon(lexicon)) {
        const file: LexiconFile = { path: filePath, scope: 'global', lexicon, exists: true };
        if (cached.text === read.text) {
          await narrowCacheMode(cachePath, own, read.mode);
          return { file };
        }
        if (opts.stale && read.text.length >= STALE_GLOBAL_MIN_BYTES) {
          previous = file.lexicon;
          previousText = cached.text;
        }
      }
    }
  } catch {
    // missing, unreadable or stale: parse for real below
  }
  // The same bytes failed last time: say so again without the parse.
  const failureSidecar = await failureRead;
  const ownFailure = failureSidecar !== undefined && ownCacheSidecar(failureSidecar) ? failureSidecar : undefined;
  const failure = ownFailure === undefined ? undefined : parseFailureEntry(ownFailure.text, key, read.text);
  if (ownFailure !== undefined && failure !== undefined) await narrowCacheMode(failurePath, ownFailure, read.mode);
  if (failure !== undefined) throw new Error(`${failure.kind === 'yaml' ? 'Failed to parse lexicon YAML' : 'Invalid lexicon'} at ${filePath}: ${failure.reason}`);
  if (previous !== undefined) {
    // A few milliseconds on the list items the edit touched, so a broken edit
    // is named now rather than from the prompt after the background refresh.
    const staleProblem = (await import('./edit-check.js')).checkLexiconEdit(previousText, read.text);
    return { file: { path: filePath, scope: 'global', lexicon: previous, exists: true }, stale: true, ...(staleProblem !== undefined ? { staleProblem } : {}) };
  }
  let file: LexiconFile;
  try {
    file = await parseLexiconText(read.text, filePath, 'global');
  } catch (err) {
    if (opts.writeBack !== false) await writeParseFailure(filePath, read.text, err, read.mode);
    throw err;
  }
  if (opts.writeBack !== false) {
    await writeParseCache(filePath, read.text, file.lexicon, read.mode);
    await fs.unlink(failurePath).catch(() => undefined);
  }
  return { file };
}

/**
 * Smallest global lexicon (bytes of YAML) `loadLexicon` with `staleGlobal`
 * serves from the previous parse once it has changed: 64 KB, about 800
 * terms, where a fresh parse and index build start to take most of the
 * hook's 200 ms budget. A smaller file is parsed at once.
 */
export const STALE_GLOBAL_MIN_BYTES = 64 * 1024;

/**
 * The global lexicon text that last failed to parse or validate, kept beside
 * it (`parse-failure.json`) with the reason, so the next read of exactly
 * those bytes throws the same error without parsing again.
 *
 * A global file that does not parse is reported on every prompt (the hook's
 * "is correcting nothing" note) until the user fixes it, and each prompt
 * parsed it again: a 5000-term file that failed validation cost about 400 ms
 * of YAML parse and schema check per prompt, twice the hook's budget, to
 * reach the same answer. Like the parse cache, reuse is decided by the
 * content: an entry is a hit only when its `text` is the file's text,
 * character for character, so any edit (the fix included) parses for real;
 * a success deletes the entry. It is written only for a file of at least
 * PARSE_CACHE_MIN_BYTES, with the lexicon's own permission bits, and holds
 * the reason only (the error message without its path, which is the current
 * path when it is thrown again).
 */
export const PARSE_FAILURE_FILE_NAME = 'parse-failure.json';

/** Entry format of PARSE_FAILURE_FILE_NAME. */
export const PARSE_FAILURE_VERSION = 1;

/** The two store errors a lexicon text can fail with: `kind` picks the message prefix. */
interface ParseFailure {
  kind: 'yaml' | 'schema';
  reason: string;
}

/** The cached failure in `raw` (PARSE_FAILURE_FILE_NAME's text, undefined when missing) for exactly `text` of the global file `key`, else undefined. Never throws. */
function parseFailureEntry(raw: string | undefined, key: string, text: string): ParseFailure | undefined {
  if (raw === undefined || !cacheableText(text)) return undefined;
  try {
    const cached: unknown = JSON.parse(raw);
    if (
      isRecord(cached) &&
      cached.version === PARSE_FAILURE_VERSION &&
      cached.path === key &&
      cached.text === text &&
      (cached.kind === 'yaml' || cached.kind === 'schema') &&
      typeof cached.reason === 'string'
    ) {
      return { kind: cached.kind, reason: cached.reason };
    }
  } catch {
    // missing, unreadable or foreign: parse for real
  }
  return undefined;
}

/** Record `err` (a parseLexiconText error) as the failure of `text`. Best effort, never throws. */
async function writeParseFailure(filePath: string, text: string, err: unknown, mode: number): Promise<void> {
  if (!cacheableText(text)) return;
  const message = errorMessage(err);
  const yaml = `Failed to parse lexicon YAML at ${filePath}: `;
  const schema = `Invalid lexicon at ${filePath}: `;
  const failure: ParseFailure | undefined = message.startsWith(yaml)
    ? { kind: 'yaml', reason: message.slice(yaml.length) }
    : message.startsWith(schema)
      ? { kind: 'schema', reason: message.slice(schema.length) }
      : undefined;
  if (failure === undefined) return;
  try {
    await writeFileAtomic(
      path.join(path.dirname(filePath), PARSE_FAILURE_FILE_NAME),
      JSON.stringify({ version: PARSE_FAILURE_VERSION, path: path.resolve(filePath), text, ...failure }),
      { mode: cacheWriteMode(mode) },
    );
  } catch {
    // a cache, not state: the next read parses again
  }
}

/**
 * Record `lexicon` as the parse of `text` for the global file at `filePath`
 * (see PARSE_CACHE_FILE_NAME). Best effort, never throws. `lexicon` must be
 * what `parseLexicon` returned for exactly `text`.
 */
async function writeParseCache(filePath: string, text: string, lexicon: Lexicon, mode: number): Promise<void> {
  if (!cacheableText(text)) return;
  try {
    const lexiconJson = JSON.stringify(lexicon);
    await writeFileAtomic(
      path.join(path.dirname(filePath), PARSE_CACHE_FILE_NAME),
      JSON.stringify({ version: PARSE_CACHE_VERSION, path: path.resolve(filePath), text, sum: cacheChecksum(lexiconJson), lexicon: lexiconJson }),
      { mode: cacheWriteMode(mode) },
    );
  } catch {
    // a cache, not state: the next read parses again
  }
}

/**
 * Entries the project parse cache and the index cache each keep, the main
 * file included. The main file (`project-parse-cache.json`,
 * `index-cache.json`) holds the entry used last, so a prompt in the same repo
 * reads one file exactly as before; up to CACHE_ENTRIES - 1 others wait in
 * spill files beside it (`<name>.<8 hex>.json`, the hex a `cacheChecksum`
 * of the project path), so switching between a few repos does not rebuild
 * each time. Moving an entry between the main file and a spill file is a
 * rename, so it keeps its 0600 mode and is never rewritten; a spill file's
 * mtime is when it was last the main entry, and the oldest past the limit is
 * deleted. Every entry is validated exactly as the main one was, wherever it
 * is read from; a checksum collision only costs a miss.
 */
export const CACHE_ENTRIES = 4;

/** The spill file beside `mainPath` for the entry identified by `id` (a project path, or '' for the global lexicon alone). */
function cacheSpillPath(mainPath: string, id: string): string {
  return `${mainPath.replace(/\.json$/, '')}.${cacheChecksum(id)}.json`;
}

/**
 * Move the main entry at `mainPath` (identified by `mainId`) to its spill
 * file, mark it used now, then delete the least recently used spill files
 * past CACHE_ENTRIES - 1. Best effort, never throws.
 */
async function spillCacheEntry(mainPath: string, mainId: string): Promise<void> {
  const spill = cacheSpillPath(mainPath, mainId);
  try {
    await fs.rename(mainPath, spill);
    const now = new Date();
    await fs.utimes(spill, now, now);
  } catch {
    return;
  }
  try {
    const dir = path.dirname(mainPath);
    const stem = path.basename(mainPath).replace(/\.json$/, '');
    const names = (await fs.readdir(dir)).filter((n) => n.length === stem.length + 14 && n.startsWith(`${stem}.`) && /\.[0-9a-f]{8}\.json$/.test(n));
    if (names.length <= CACHE_ENTRIES - 1) return;
    const aged: { name: string; mtime: number }[] = [];
    for (const name of names) {
      const st = await fs.stat(path.join(dir, name)).catch(() => undefined);
      if (st) aged.push({ name, mtime: st.mtimeMs });
    }
    aged.sort((a, b) => a.mtime - b.mtime);
    for (const { name } of aged.slice(0, Math.max(0, aged.length - (CACHE_ENTRIES - 1)))) {
      await fs.unlink(path.join(dir, name)).catch(() => undefined);
    }
  } catch {
    // a cache, not state: a spill file too many costs only disk
  }
}

/**
 * Make the spill entry for `id` the main one, spilling the current main entry
 * (identified by `mainId`, when there is one) first. Best effort, never throws.
 */
async function promoteCacheEntry(mainPath: string, id: string, mainId: string | undefined): Promise<void> {
  if (mainId !== undefined && mainId !== id) await spillCacheEntry(mainPath, mainId);
  await fs.rename(cacheSpillPath(mainPath, id), mainPath).catch(() => undefined);
}

/**
 * The parse of the last trusted project lexicon `loadLexicon` merged, kept
 * beside the global lexicon (`project-parse-cache.json`, mode 0600) with the
 * exact text it came from and the sha256 of those bytes.
 *
 * A trusted project file cost the prompt hook its YAML parse and schema
 * validation (about 20 ms for 200 terms) and loading node:crypto to hash it
 * for the trust check (about 10 ms more) on every prompt, which put a
 * 2000-term global plus 200-term project lexicon over the 200 ms budget.
 *
 * Reuse is decided by the content, never by metadata: the entry is a hit
 * only when its `text`, encoded as UTF-8, is byte for byte the file just read
 * (comparing decoded text alone would let two byte strings that decode to
 * the same replacement characters match). For those bytes the stored
 * `sha256` is the value hashing them would give, so the trust check still
 * compares the pinned hash with the hash of the bytes being merged; the
 * cache only remembers a computation. It does not decide trust: the registry
 * is read and compared on every load as before, so an untrust, a re-pin or a
 * changed file is seen at once. The entry is only written for a file the
 * gate just found trusted, and only in the global config directory, where
 * `trust.json` itself lives: anyone able to forge the entry could equally
 * edit the registry, so it adds no new way in. `sum` (see `cacheChecksum`)
 * catches a damaged entry, not a forged one. Up to CACHE_ENTRIES entries,
 * one per project file, least recently used out (see CACHE_ENTRIES), so
 * alternating between a few repos does not parse each time.
 *
 * Every trusted project file is cached, whatever its size. A file under
 * PARSE_CACHE_MIN_BYTES used to be left out, on the theory that a small file
 * parses in a few milliseconds; measured, a 10-term file still cost the warm
 * prompt about 30 to 45 ms and a 100-term one 55 to 65 ms (the YAML parse and
 * schema validation on a cold process, plus loading node:crypto for the
 * hash). Size plays no part in the argument above: reuse is still for
 * identical bytes only, the entry is still written only for a file the gate
 * just found trusted, and only in the global config directory.
 */
export const PROJECT_PARSE_CACHE_FILE_NAME = 'project-parse-cache.json';

/**
 * Entry format of PROJECT_PARSE_CACHE_FILE_NAME. 1 held a parse that gave
 * every term `never: []`, 2 one made before the schema refused U+FFFE,
 * U+FFFF and unpaired surrogates; such an entry is reparsed and replaced.
 */
export const PROJECT_PARSE_CACHE_VERSION = 3;

/** A project file read for `loadLexicon`, and whether its parse came from the cache. */
interface ProjectRead {
  file: LexiconFile;
  /** The bytes read, when the parse did not come from the cache (so it may be written). */
  fresh?: { text: string };
}

/** A project file's bytes as read for `loadLexicon`, and the cached parse of exactly those bytes, if any. */
interface ProjectBytes {
  text: string;
  bytes: Buffer;
  cached?: { lexicon: Lexicon; sha256: string };
  /** The cached parse came from a spill file, not the main entry (see CACHE_ENTRIES). */
  fromSpill?: boolean;
  /** The project path the main entry is for, when it is one this version reads. */
  mainId?: string;
}

/** Read a project file and look its bytes up in the project parse cache; undefined when it does not exist. */
async function readProjectBytes(filePath: string, globalPath: string): Promise<ProjectBytes | undefined> {
  const mainPath = path.join(path.dirname(globalPath), PROJECT_PARSE_CACHE_FILE_NAME);
  // The main cache entry is read with the file, not after it, so a hit pays
  // one round-trip for both; a spill entry is read only when the main one is
  // another path's.
  const mainRead = fs.readFile(mainPath, 'utf8').catch(() => undefined);
  const read = await readLexiconText(filePath);
  if (read === undefined) return undefined;
  const out: ProjectBytes = { text: read.text, bytes: read.bytes };
  const key = path.resolve(filePath);
  const main = parseProjectCacheEntry(await mainRead, key, read.bytes, read.text);
  out.mainId = main.id;
  if (main.hit) out.cached = main.hit;
  else if (main.id !== key) {
    const spillRaw = await fs.readFile(cacheSpillPath(mainPath, key), 'utf8').catch(() => undefined);
    const spill = parseProjectCacheEntry(spillRaw, key, read.bytes, read.text);
    if (spill.hit) {
      out.cached = spill.hit;
      out.fromSpill = true;
    }
  }
  return out;
}

/**
 * One project parse cache entry's text (`raw`, undefined when the file was
 * missing or unreadable): which project path it is for (`id`, when its
 * version is this one), and its parse and sha256 when it is for `key` and its
 * text, encoded as UTF-8, is byte for byte `bytes`.
 */
function parseProjectCacheEntry(
  raw: string | undefined,
  key: string,
  bytes: Buffer,
  text: string,
): { id?: string; hit?: { lexicon: Lexicon; sha256: string } } {
  try {
    const cached: unknown = raw === undefined ? undefined : JSON.parse(raw);
    if (!isRecord(cached) || cached.version !== PROJECT_PARSE_CACHE_VERSION || typeof cached.path !== 'string') return {};
    const id = cached.path;
    if (
      cached.path === key &&
      cached.text === text &&
      typeof cached.sha256 === 'string' &&
      /^[0-9a-f]{64}$/.test(cached.sha256) &&
      typeof cached.lexicon === 'string' &&
      cached.sum === cacheChecksum(`${cached.sha256}${cached.lexicon}`) &&
      Buffer.from(cached.text, 'utf8').equals(bytes)
    ) {
      const lexicon: unknown = JSON.parse(cached.lexicon);
      if (isCachedLexicon(lexicon)) return { id, hit: { lexicon, sha256: cached.sha256 } };
    }
    return { id };
  } catch {
    // missing, unreadable or damaged: parse for real
    return {};
  }
}

/**
 * Remember on `file` the hash of the bytes in `read`: the cached sha256 when
 * the cache had those bytes, else the bytes themselves, hashed on demand.
 */
function rememberProjectBytes(file: LexiconFile, read: ProjectBytes): void {
  if (read.cached) rememberParsedHash(file, read.cached.sha256);
  else rememberParsedBytes(file, read.bytes);
}

/**
 * False only when nothing is at `filePath` (ENOENT, as `readLexiconText` reads
 * it), so a file removed since the walk found it still loads as no project
 * file. Anything else there, readable or not, is a file the gate must name.
 */
async function projectFileExists(filePath: string): Promise<boolean> {
  try {
    await fs.stat(filePath);
    return true;
  } catch (err) {
    return !isEnoent(err);
  }
}

/**
 * The trust gate's verdict on a project file before its bytes are read: true
 * when it is 'untrusted' whatever it holds (`untrustedByPath`) and something
 * is there. The registry answer and the stat run together: which file exists
 * does not change whether the path is trusted, and an extra stat is cheaper
 * than a serial round-trip on every load.
 */
async function untrustedGate(filePath: string, opts: StoreOptions): Promise<boolean> {
  const [untrusted, exists] = await Promise.all([untrustedByPath(filePath, opts), projectFileExists(filePath)]);
  return untrusted && exists;
}

/** The project `LexiconFile` for `read`: the cached parse, or the YAML parsed now (which throws for a bad file). */
async function projectFileOf(filePath: string, read: ProjectBytes | undefined): Promise<ProjectRead> {
  if (read === undefined) return { file: { path: filePath, scope: 'project', lexicon: emptyLexicon(), exists: false } };
  if (read.cached) {
    const file: LexiconFile = { path: filePath, scope: 'project', lexicon: read.cached.lexicon, exists: true };
    rememberProjectBytes(file, read);
    return { file };
  }
  const file = await parseLexiconText(read.text, filePath, 'project');
  rememberProjectBytes(file, read);
  return { file, fresh: { text: read.text } };
}

/**
 * Record `file` (just parsed from `text`, and just found trusted) as the
 * project parse cache entry. Best effort, never throws.
 */
async function writeProjectParseCache(file: LexiconFile, text: string, globalPath: string, mainId: string | undefined): Promise<void> {
  try {
    const sha256 = await recalledParsedHash(file);
    if (sha256 === undefined) return;
    const lexiconJson = JSON.stringify(file.lexicon);
    const mainPath = path.join(path.dirname(globalPath), PROJECT_PARSE_CACHE_FILE_NAME);
    const key = path.resolve(file.path);
    // Another repo's entry moves aside rather than being overwritten (see CACHE_ENTRIES).
    if (mainId !== undefined && mainId !== key) await spillCacheEntry(mainPath, mainId);
    await writeFileAtomic(
      mainPath,
      JSON.stringify({
        version: PROJECT_PARSE_CACHE_VERSION,
        path: key,
        sha256,
        text,
        sum: cacheChecksum(`${sha256}${lexiconJson}`),
        lexicon: lexiconJson,
      }),
      { mode: 0o600 },
    );
    // A stale spill entry for this file is superseded by the main one.
    if (mainId !== key) await fs.unlink(cacheSpillPath(mainPath, key)).catch(() => undefined);
  } catch {
    // a cache, not state: the next load parses again
  }
}

/**
 * The compiled matcher index of the last lexicon the prompt hook matched
 * against, kept beside the global lexicon (`index-cache.json`) so a fresh
 * hook process does not rebuild it (about 55 ms for 2000 terms). The indexes
 * of up to CACHE_ENTRIES - 1 other merges (another repo's project file, or
 * the global lexicon alone) wait in spill files beside it, least recently
 * used out, so switching repos does not rebuild each time.
 *
 * The entry is keyed by `indexKey(lexicon)`: everything `buildIndex` reads
 * from the lexicon (canonicals, aliases, never-words, caseSensitive, the
 * matcher settings) and the index format version, compared as a string. So
 * it is valid for exactly the lexicon in hand, whichever files that lexicon
 * came from, and the trust gate is untouched: an untrusted project file is
 * not in `loaded.merged`, so it is not in the key either. A damaged file
 * fails JSON.parse, the key comparison or `deserializeIndex`'s type and range
 * checks, and costs a rebuild. The file is only ever written in the global lexicon's
 * directory, mode 0600, never in a project directory, and for every lexicon
 * that has a term (INDEX_CACHE_MIN_TERMS).
 */
export const INDEX_CACHE_FILE_NAME = 'index-cache.json';

/**
 * Smallest merged lexicon (terms) whose index is cached: any that has a term.
 * It was 150, on the theory that a small index builds faster than the file
 * reads. In a fresh process it does not: the first `buildIndex` call pays for
 * compiling the fold, collapse and metaphone code whatever the size (about
 * 5 ms for 20 terms, 7 ms for 140), against 1 to 2.5 ms to read and rebuild
 * the same index from the entry. A typical lexicon is well under 150 terms,
 * so every prompt built its index from scratch.
 */
export const INDEX_CACHE_MIN_TERMS = 1;

/**
 * The matcher and its index (de)serializer, imported on first use (see
 * matching.ts for why): most callers of this module never match text. The
 * paths that do (the prompt hook, `normalize`) reach it through
 * loadMatcherIndex.
 */
type Indexing = typeof import('./matching.js');

/**
 * The matcher index for `loaded.merged`: from `index-cache.json` when the
 * entry there was built from the same matcher inputs, else built now (and,
 * unless the lexicon is empty, written back best-effort). Never throws for a
 * cache problem; `write: false` skips the write-back.
 *
 * `cacheText` is the main entry's read started earlier: a caller that knows
 * it wants the index (the prompt hook, `lexicon normalize`) kicks off
 * `fs.readFile(<dirname of global>/index-cache.json, 'utf8').catch(() => undefined)`
 * while `loadLexicon` is still resolving and hands the promise over, so the
 * read does not wait for everything between the load and this call. An
 * undefined resolution reads the file here, as before.
 */
export async function loadMatcherIndex(
  loaded: Pick<LoadedLexicon, 'merged' | 'global'> & { project?: Pick<LexiconFile, 'path'> },
  opts: { write?: boolean; cacheText?: Promise<string | undefined> } = {},
): Promise<MatcherIndex> {
  const lexicon = loaded.merged;
  const ix = await import('./matching.js');
  if (lexicon.terms.length < INDEX_CACHE_MIN_TERMS) return ix.buildIndex(lexicon);
  const cachePath = path.join(path.dirname(loaded.global.path), INDEX_CACHE_FILE_NAME);
  const key = ix.indexKey(lexicon);
  const project = loaded.project ? path.resolve(loaded.project.path) : undefined;
  // Which merge an entry is for: the project path, or '' for the global lexicon alone (see CACHE_ENTRIES).
  const id = project ?? '';
  const head = indexCacheHead(ix.INDEX_FORMAT_VERSION, key, project);
  let mainId: string | undefined;
  try {
    let text = await opts.cacheText?.catch(() => undefined);
    text ??= await fs.readFile(cachePath, 'utf8');
    const mainProject = indexHeadProject(text, ix.INDEX_FORMAT_VERSION);
    mainId = mainProject === null ? '' : mainProject;
    const index = indexFromEntry(ix, text, head, key, lexicon);
    if (index) return index;
  } catch {
    // missing or unreadable: look further, then rebuild below
  }
  const write = opts.write !== false;
  if (mainId !== id) {
    // Another merge's entry is the main one: this one may be waiting in a spill file.
    try {
      const index = indexFromEntry(ix, await fs.readFile(cacheSpillPath(cachePath, id), 'utf8'), head, key, lexicon);
      if (index) {
        if (write) await promoteCacheEntry(cachePath, id, mainId);
        return index;
      }
    } catch {
      // no spill entry for this merge
    }
  }
  const index = ix.buildIndex(lexicon);
  if (write) {
    if (mainId !== undefined && mainId !== id) await spillCacheEntry(cachePath, mainId);
    await writeIndexCache(ix, cachePath, key, index, project);
    // A stale spill entry for this merge is superseded by the main one.
    if (mainId !== id) await fs.unlink(cacheSpillPath(cachePath, id)).catch(() => undefined);
  }
  return index;
}

/**
 * The index an entry's JSON `text` holds, when it was built for exactly `key`
 * (and the merge `head` names) and deserializes; else undefined. Throws for
 * JSON that does not parse.
 */
function indexFromEntry(ix: Indexing, text: string, head: string, key: string, lexicon: Lexicon): MatcherIndex | undefined {
  // Cheap rejections first: the key is a prefix of the file (see below), so
  // a different lexicon is told apart before anything is parsed.
  if (!text.startsWith(head)) return undefined;
  const cached: unknown = JSON.parse(text);
  if (!isRecord(cached) || cached.version !== ix.INDEX_FORMAT_VERSION || cached.key !== key) return undefined;
  return ix.deserializeIndex(cached.index, lexicon) ?? undefined;
}

/**
 * The start of an entry's JSON up to and including its key:
 * `{"version":N,"project":"<path>","key":"..."` for a merge with a trusted
 * project file, `{"version":N,"key":"..."` for the global lexicon alone.
 */
function indexCacheHead(version: number, key: string, project: string | undefined): string {
  const head = JSON.stringify(project === undefined ? { version, key } : { version, project, key });
  return head.slice(0, -1);
}

/**
 * Replace the index cache entry at `cachePath`. `project` is the absolute
 * path of the trusted project file merged into the indexed lexicon, if any,
 * so a later write can rebuild the entry for the same merge (see
 * refreshIndexCache). Best effort, never throws.
 */
async function writeIndexCache(ix: Indexing, cachePath: string, key: string, index: MatcherIndex, project?: string): Promise<void> {
  try {
    // `version`, `project` and `key` lead the object so loadMatcherIndex's
    // prefix check works and indexCacheProject reads the project from the head.
    const out = JSON.stringify({ version: ix.INDEX_FORMAT_VERSION, ...(project !== undefined ? { project } : {}), key, index: ix.serializeIndex(index) });
    await writeFileAtomic(cachePath, out, { mode: 0o600 });
  } catch {
    // a cache, not state
  }
}

/**
 * Which merge the entry at `cachePath` indexes, read from the first bytes of
 * the file only (the whole entry is about 700 KB for 2000 terms, and parsing
 * it costs a write about 20 ms): the absolute path of the project file merged
 * in, `null` for the global lexicon alone, `undefined` when there is no entry
 * or its head is not one this version writes.
 */
async function indexCacheProject(cachePath: string): Promise<string | null | undefined> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(cachePath, 'r');
    const buf = Buffer.alloc(INDEX_CACHE_HEAD_BYTES);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return indexHeadProject(buf.toString('utf8', 0, bytesRead), (await import('./matching.js')).INDEX_FORMAT_VERSION);
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * The merge an index cache entry's JSON (or its first bytes) is for, from its
 * head: the project path, `null` for the global lexicon alone, `undefined`
 * when the head is not one this version writes.
 */
function indexHeadProject(head: string, version: number): string | null | undefined {
  try {
    const m = /^\{"version":(\d+),(?:"project":("(?:[^"\\]|\\.)*"),)?"key":/.exec(head);
    if (!m || Number(m[1]) !== version) return undefined;
    if (m[2] === undefined) return null;
    const project: unknown = JSON.parse(m[2]);
    return typeof project === 'string' && path.isAbsolute(project) ? project : undefined;
  } catch {
    return undefined;
  }
}

/** Bytes of an index cache entry indexCacheProject reads: past any project path. */
const INDEX_CACHE_HEAD_BYTES = 8192;

/**
 * Why the index cache beside `globalPath` (INDEX_CACHE_FILE_NAME) cannot be
 * used: `is not a file` (a directory there is never replaced, so every match
 * builds the index again), `cannot be read (EACCES)`, or `does not start the
 * way an index cache does` (damaged; it is rebuilt on a match). Undefined
 * when it is missing or reads as a cache entry of any version (an older
 * version's entry is simply rebuilt). Reads only the head. For `lexicon doctor`.
 */
export async function indexCacheProblem(globalPath: string): Promise<string | undefined> {
  const cachePath = path.join(path.dirname(globalPath), INDEX_CACHE_FILE_NAME);
  let handle: fs.FileHandle | undefined;
  try {
    const st = await fs.stat(cachePath);
    if (!st.isFile()) return 'is not a file';
    handle = await fs.open(cachePath, 'r');
    const buf = Buffer.alloc(64);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead === 0) return undefined;
    return /^\{"version":\d+,/.test(buf.toString('utf8', 0, bytesRead)) ? undefined : 'does not start the way an index cache does';
  } catch (e) {
    const code = errorCode(e);
    if (code === 'ENOENT') return undefined;
    return `cannot be read (${code ?? errorMessage(e)})`;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * After a write to a lexicon file, rebuild an existing index cache entry for
 * the merge the next prompt will match against, so it reads the entry instead
 * of building the index (about 55 ms for 2000 terms, plus writing it back).
 *
 * The entry rebuilt is the main one: the merge the hook (or `lexicon serve`,
 * or an MCP normalize) matched last, the global lexicon alone or with one
 * trusted project file. Spill entries for other merges (see CACHE_ENTRIES)
 * are left as they are; one a global write made stale costs its repo one
 * rebuild on its next prompt, as before. A write to the global file rebuilds it for that same merge,
 * reading the project path the entry records; a write to a project file
 * rebuilds it for the global lexicon merged with that file, since its repo is
 * where the next prompt is likely to be. Both go through `loadLexicon` and
 * `loadMatcherIndex`, exactly the hook's path, so the trust gate decides what
 * is merged: a project file that is not trusted (or no longer exists) is left
 * out, as the hook would leave it out, and a project-scope write left
 * untrusted changes nothing. An entry already keyed for the result is left as
 * it is. Nothing happens where there is no entry, so a user who never runs
 * the hook does not pay a build on every write. Best effort, never throws.
 *
 * Exported for the writers outside this module that replace a lexicon file
 * themselves or re-pin its trust afterwards (pack install and uninstall,
 * and so the registry's install, update and removal, `lexicon review` and
 * `lexicon edit`): they call it
 * once the file and its trust entry are final, as `addTerm` does. For a
 * global write whose entry indexes the global lexicon alone it rebuilds that
 * entry from the file on disk (and so refreshes the parse cache too), which
 * covers a file another program rewrote, such as the user's editor.
 */
export async function refreshIndexCache(written: { scope: TermScope; path: string }, opts: StoreOptions = {}): Promise<void> {
  try {
    const globalPath = written.scope === 'global' ? written.path : resolveGlobalPath(opts);
    const cachePath = path.join(path.dirname(globalPath), INDEX_CACHE_FILE_NAME);
    if (!existsSync(cachePath)) return;
    const project = written.scope === 'project' ? path.resolve(written.path) : await indexCacheProject(cachePath);
    if (project === null) {
      const global = await readGlobalLexiconCached(globalPath);
      const merged = mergeLexicons(global.lexicon);
      // An empty lexicon is never indexed: leave the old entry alone, as prebuildIndexCache does.
      if (merged.terms.length >= INDEX_CACHE_MIN_TERMS) await loadMatcherIndex({ merged, global });
      return;
    }
    if (typeof project !== 'string') return;
    // Only the merge (global plus a trusted project file) is indexed, so a
    // project file that is no longer trusted is never parsed here.
    const loaded = await loadLexicon({
      globalPath,
      cwd: path.dirname(project),
      parseSkipped: false,
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      ...(opts.home !== undefined ? { home: opts.home } : {}),
    });
    // A project write the trust gate leaves out of the merge changed nothing the hook matches.
    if (written.scope === 'project' && (loaded.project === undefined || path.resolve(loaded.project.path) !== project)) return;
    await loadMatcherIndex(loaded);
  } catch {
    // a cache, not state: the hook builds it instead
  }
}

/**
 * Pre-build the index cache for a global lexicon file this module just wrote
 * (`lexicon` is its parse). Without it, the first prompt after every write
 * rebuilt and wrote the index inside the hook: about 55 ms of build plus the
 * write, which put a 2000-term lexicon over the hook's 200 ms budget. A write
 * that already holds the parse pays only the build and the write here, once,
 * outside any prompt. When the entry there indexes the global lexicon merged
 * with a trusted project file, refreshIndexCache rebuilds it for that merge
 * instead; the entry is never written into a project directory. Nothing is
 * written for an empty lexicon, matching loadMatcherIndex.
 *
 * It only refreshes an entry that is already there: one exists once the
 * hook, `lexicon serve` or an MCP normalize has matched against the lexicon,
 * so a user who never runs any of them does not pay a build (60 to
 * 100 ms for 2000 terms in a fresh process) on every `add`.
 */
async function prebuildIndexCache(filePath: string, lexicon: Lexicon): Promise<void> {
  const cachePath = path.join(path.dirname(filePath), INDEX_CACHE_FILE_NAME);
  if (!existsSync(cachePath)) return;
  const project = await indexCacheProject(cachePath);
  if (typeof project === 'string') return refreshIndexCache({ scope: 'global', path: filePath });
  if (lexicon.terms.length < INDEX_CACHE_MIN_TERMS) return;
  try {
    const merged = mergeLexicons(lexicon);
    const ix = await import('./matching.js');
    await writeIndexCache(ix, cachePath, ix.indexKey(merged), ix.buildIndex(merged));
  } catch {
    // a cache, not state: the hook builds it instead
  }
}

/**
 * Serialize, check the result reads back, then replace the file.
 *
 * The check is the whole point of the ordering. An import of a mis-decoded
 * file (a UTF-16LE dictionary read as UTF-8, say) produces terms full of NUL
 * bytes; those serialize happily and only fail on the way back in, so writing
 * first and validating afterwards left a lexicon that no command could read
 * and no command could repair. Nothing is replaced until the bytes we are
 * about to write have been through the reader's own pipeline, and the previous
 * contents are kept at `<path>.bak` either way.
 *
 * The write takes the file's lock, so a caller that only writes is still safe
 * against a concurrent writer. A caller that *reads, edits and writes* has to
 * hold the lock across all three: see `withLexiconLock` below, which this
 * re-enters rather than deadlocking on.
 *
 * `pinCommittedHits` runs first, inside that lock, so no writer can raise a
 * counter in the file: counts live in `hits.json`.
 */
export async function writeLexiconFile(file: LexiconFile): Promise<void> {
  await withLexiconLock(file.path, async () => {
    const { text, readBack } = await prepareLexiconWrite(file);
    await writeFileAtomic(file.path, text, { backup: true });
    // What is on disk now is what this wrote: writeAndTrust pins exactly that.
    if (file.scope === 'project') rememberParsedBytes(file, text);
    // The next loadLexicon (the prompt hook, usually) would otherwise parse
    // the YAML it just wrote, the slowest thing a hook can do: hand it the
    // parse this write already did.
    if (file.scope === 'global') {
      const mode = await fs.stat(file.path).then((st) => st.mode & 0o777, () => undefined);
      if (mode !== undefined) await writeParseCache(file.path, text, readBack, mode);
      // Same for the compiled matcher index the hook reads next.
      await prebuildIndexCache(file.path, readBack);
    }
  });
  file.exists = true;
}

/** Shared by real and preview writes; the caller holds the lexicon lock. */
async function prepareLexiconWrite(file: LexiconFile): Promise<{ text: string; readBack: Lexicon }> {
  await pinCommittedHits(file);
  const ordered = orderLexicon(file.lexicon);
  const existing = await readLexiconText(file.path).catch(() => undefined);
  const [yaml, { parseLexicon }] = await Promise.all([yamlModule(), schemaModule()]);
  const header = HEADER_COMMENT.split('\n')
    .map((line) => (line ? `# ${line}` : '#'))
    .join('\n');
  const text =
    (existing && updateInPlace(existing.text, ordered, yaml)) ??
    `${header}\n\n${yaml.stringify(ordered, { lineWidth: 0 })}`;
  return { text, readBack: assertReadsBack(text, file.path, { parseYaml: yaml.parse, parseLexicon }) };
}

/**
 * The file's existing text with `ordered` written into it, or undefined when
 * that text is not a lexicon document we can edit (a parse error, a non-map
 * root, a `terms` that is not a list).
 *
 * A lexicon file is often hand-written and committed (a project's
 * `.lexicon.yaml`), so re-serializing it from scratch on every `learn` or
 * `add` replaced its comments with our header, turned every `[a, b]` into a
 * block list and added a `never: []` to each term: one learned alias became a
 * whole-file diff. Editing the parsed document instead keeps comments, flow
 * style and key order wherever a value did not change; only the values that
 * did are rewritten, terms are matched by canonical, and removed keys and
 * terms are dropped.
 */
interface OrderedLexicon {
  version: Lexicon['version'];
  settings?: Record<string, unknown>;
  terms: Record<string, unknown>[];
}

function updateInPlace(text: string, ordered: OrderedLexicon, yaml: typeof import('yaml')): string | undefined {
  const { isMap, isScalar, isSeq } = yaml;
  let doc: Document;
  try {
    doc = yaml.parseDocument(text, { prettyErrors: false });
  } catch {
    return undefined;
  }
  if (doc.errors.length > 0 || !isMap(doc.contents)) return undefined;
  const root = doc.contents;
  const terms = root.get('terms', true);
  if (terms !== undefined && terms !== null && !(isSeq(terms) || (isScalar(terms) && terms.value === null))) {
    return undefined;
  }
  const byCanonical = new Map<string, YAMLMap>();
  if (isSeq(terms)) {
    for (const item of terms.items) {
      if (!isMap(item)) return undefined;
      const canonical = item.get('canonical');
      if (typeof canonical === 'string' && !byCanonical.has(canonical.toLowerCase())) {
        byCanonical.set(canonical.toLowerCase(), item);
      }
    }
  }
  const { terms: newTerms, ...top } = ordered;
  updateMap(doc, root, top, ['terms'], yaml);
  const items = newTerms.map((term) => {
    const node = byCanonical.get(String(term.canonical).toLowerCase());
    if (!node) return doc.createNode(term);
    byCanonical.delete(String(term.canonical).toLowerCase());
    updateMap(doc, node, term, [], yaml);
    return node;
  });
  if (isSeq(terms)) {
    terms.items = items;
  } else {
    root.set('terms', doc.createNode(items));
  }
  return doc.toString({ lineWidth: 0, flowCollectionPadding: false });
}

/** Make `node` hold `value`'s keys, rewriting only the entries whose value changed. */
function updateMap(doc: Document, node: YAMLMap, value: Record<string, unknown>, keep: string[], yaml: typeof import('yaml')): void {
  const { isMap, isNode, isScalar, isSeq } = yaml;
  for (const pair of [...node.items]) {
    const key = isScalar(pair.key) ? pair.key.value : pair.key;
    if (typeof key === 'string' && !(key in value) && !keep.includes(key)) node.delete(key);
  }
  for (const [key, next] of Object.entries(value)) {
    const current: unknown = node.get(key, true);
    // An empty list the file did not have (`never: []` from a caller) is not worth adding.
    if (current === undefined && Array.isArray(next) && next.length === 0) continue;
    if (isMap(current) && isRecord(next)) {
      updateMap(doc, current, next, [], yaml);
      continue;
    }
    const was: unknown = current === undefined ? undefined : isScalar(current) ? current.value : isNode(current) ? current.toJSON() : current;
    if (current !== undefined && JSON.stringify(was) === JSON.stringify(next)) continue;
    const created = doc.createNode(next);
    if (isSeq(current) && isSeq(created)) created.flow = current.flow;
    node.set(key, created);
  }
}

/**
 * Force every term's `hits` back to the value the file on disk already holds,
 * and drop it entirely for a term the file does not have yet.
 *
 * This is the single choke point that keeps counters out of the lexicon files
 * (a shared, committed project file and the user's own global one alike: both
 * are counted in `hits.json`), and it is deliberately a clamp rather than a rule each
 * caller has to remember. `addTerm` will happily take a `hits` from whoever
 * called it; `merge: false` spreads a caller's term wholesale; and terms read
 * off `LoadedLexicon.merged` carry this user's own counts, because
 * `loadLexicon` adds them there. Any of those reaching a write is how the
 * counters got into git in the first place, so the write path refuses them all
 * rather than trusting nine call sites to agree.
 *
 * Counts already committed are kept, not stripped: they are somebody's data,
 * they stop growing the moment this lands, and deleting them from a tracked
 * file is the user's edit to make, not ours. `loadLexicon` treats them as a
 * floor and adds this user's own counts on top.
 *
 * A file that cannot be read (new, or being repaired after a bad write) has no
 * counts to preserve, so every `hits` is dropped.
 */
async function pinCommittedHits(file: LexiconFile): Promise<void> {
  const onDisk = new Map<string, number>();
  try {
    const current = await readLexiconFileForWrite(file.path, file.scope);
    for (const term of current.lexicon.terms) {
      if (term.hits !== undefined) onDisk.set(spellingKey(term.canonical), term.hits);
    }
  } catch {
    // Unreadable or absent: nothing on disk to preserve.
  }
  for (const term of file.lexicon.terms) {
    const committed = onDisk.get(spellingKey(term.canonical));
    if (committed === undefined) delete term.hits;
    else term.hits = committed;
  }
}

/**
 * Put `text` through exactly what `readLexiconFile` would do to it and throw
 * before any file is touched when that fails. Checking the serialized bytes
 * rather than the in-memory object is deliberate: the round trip is where a
 * value that YAML cannot express, or that the schema rejects, actually shows
 * up.
 */
function assertReadsBack(
  text: string,
  filePath: string,
  deps: { parseYaml: (s: string, o?: { prettyErrors?: boolean }) => unknown; parseLexicon: (raw: unknown) => Lexicon },
): Lexicon {
  const { parseYaml, parseLexicon } = deps;
  let raw: unknown;
  try {
    raw = parseYaml(text, { prettyErrors: false });
  } catch (err) {
    // Not an InputError: lexicon wrote this YAML itself, so a round-trip
    // failure is a serializer bug, and the bug-report hint is the honest step.
    throw new Error(
      `Refusing to write lexicon at ${filePath}: the YAML it produced does not parse back: ${errorMessage(err)}`,
    );
  }
  try {
    return parseLexicon(raw ?? emptyLexicon());
  } catch (err) {
    throw new Error(`Refusing to write lexicon at ${filePath}: ${errorMessage(err)}`);
  }
}

/**
 * Run `fn` with exclusive access to a lexicon file, across processes. Wrap the
 * whole read-modify-write in it, not just the write: five writers share these
 * files (MCP server, UserPromptSubmit hook, `lexicon serve`, the clipboard
 * daemon, the menu bar app) and two of them reading before either writes is
 * how a `learn_correction` used to disappear behind a hit counter.
 *
 * Re-entrant for the same path, so nested `writeLexiconFile` calls are free.
 * A writer that cannot get the lock throws (`FileLockError`) rather than
 * overwriting; `recordHits` is the one caller that swallows that, because a
 * lost hit count is bookkeeping and it may never throw by contract.
 */
export function withLexiconLock<T>(filePath: string, fn: () => Promise<T>, opts?: FileLockOptions): Promise<T> {
  return withFileLock(filePath, fn, opts);
}

const TERM_KEY_ORDER: (keyof Term)[] = [
  'canonical',
  'aliases',
  'phonetic',
  'category',
  'notes',
  'caseSensitive',
  'never',
  'context',
  'scope',
  'source',
  'createdAt',
  'hits',
];

/**
 * Drop `undefined` values and empty settings lists. The schema no longer
 * fills an empty `protectedWords` or `packs`, but a caller can still hand one
 * in (an emptied pack list), and without this a plain `lexicon add` would
 * litter a hand-edited file with `packs: []`.
 */
function orderLexicon(lexicon: Lexicon): OrderedLexicon {
  const settings = lexicon.settings ? stripUndefined(lexicon.settings) : undefined;
  const terms = lexicon.terms.map((term) => {
    const ordered: Record<string, unknown> = {};
    for (const key of TERM_KEY_ORDER) {
      const value = term[key];
      if (value !== undefined) ordered[key] = value;
    }
    // Any keys not in the fixed order (future additions) go last.
    for (const [key, value] of Object.entries(term)) {
      if (!(key in ordered) && value !== undefined) ordered[key] = value;
    }
    return ordered;
  });
  return settings && Object.keys(settings).length > 0
    ? { version: lexicon.version, settings, terms }
    : { version: lexicon.version, terms };
}

function stripUndefined<T extends object>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[key] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Per-user hit counts for project terms
// ---------------------------------------------------------------------------

/**
 * Usage counters live here, next to the global lexicon, for the same reason
 * the trust registry does: it is this user's file, on this user's machine, and
 * nothing in a repository should be rewritten to hold it.
 *
 * Shape: project terms keyed by absolute (symlink-resolved) project file path
 * and then by lowercased canonical; global terms by lowercased canonical:
 *
 *   { "version": 1,
 *     "projects": { "/repo/.lexicon.yaml": { "ashlr.ai": 11 } },
 *     "global": { "vercel": 4 } }
 *
 * Global terms used to be counted in the global lexicon itself. Rewriting that
 * file on every matching prompt made the hook miss its budget and churned the
 * user's backups, so they are counted here too. A `hits` value already in a
 * lexicon file is kept as a floor (`pinCommittedHits`) and these counts are
 * added on top.
 */
export const HITS_FILE_NAME = 'hits.json';

export interface HitsRegistry {
  version: 1;
  /** Project file path -> lowercased canonical -> count. */
  projects: Record<string, Record<string, number>>;
  /** Global-scope terms: lowercased canonical -> count. Absent until the first one is counted. */
  global?: Record<string, number>;
}

/** `<dirname(global lexicon)>/hits.json`; follows LEXICON_PATH and XDG_CONFIG_HOME. */
export function getHitsPath(opts: StoreOptions = {}): string {
  return path.join(path.dirname(resolveGlobalPath(opts)), HITS_FILE_NAME);
}

// spellingKey lives in core/spellings.ts so edit-check (imported below) can
// share it without a cycle; it stays a store.js export for the callers
// outside this module that look a term or an alias up the way the store does
// (MCP tools, `lexicon doctor`).
export { spellingKey } from './spellings.js';

function emptyHitsRegistry(): HitsRegistry {
  return { version: 1, projects: {} };
}

/**
 * The most `hits.json` is read. The prompt hook reads it on every matching
 * prompt and must finish in 200ms, so a file grown (or replaced) past this is
 * not read at all. A real one stays far below it: one short key and a count
 * per term the user has dictated, per project.
 */
export const MAX_HITS_BYTES = 2 * 1024 * 1024;

interface HitsRegistryRead {
  registry: HitsRegistry;
  /** Set when the file exists but could not be used; `registry` is then empty. */
  problem?: string;
}

async function loadHitsRegistry(opts: StoreOptions): Promise<HitsRegistryRead> {
  const hitsPath = getHitsPath(opts);
  const tooLarge = (size: number): HitsRegistryRead => ({
    registry: emptyHitsRegistry(),
    problem: `is ${size} bytes, over the ${MAX_HITS_BYTES} byte limit`,
  });
  let text: string;
  try {
    // The size is checked before the read so an oversized file costs one
    // stat, not a parse, and again on what was read in case it grew.
    const st = await fs.stat(hitsPath);
    if (st.isDirectory()) return { registry: emptyHitsRegistry(), problem: 'cannot be read (EISDIR)' };
    if (!st.isFile()) return { registry: emptyHitsRegistry(), problem: 'is not a regular file' };
    if (st.size > MAX_HITS_BYTES) return tooLarge(st.size);
    text = await fs.readFile(hitsPath, 'utf8');
  } catch (e) {
    const code = errorCode(e);
    if (code === 'ENOENT') return { registry: emptyHitsRegistry() };
    return { registry: emptyHitsRegistry(), problem: `cannot be read (${code ?? errorMessage(e)})` };
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_HITS_BYTES) return tooLarge(Buffer.byteLength(text, 'utf8'));
  text = stripBom(text);
  // An empty file holds no counts, so there is nothing a write could lose.
  if (text.trim() === '') return { registry: emptyHitsRegistry() };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { registry: emptyHitsRegistry(), problem: `is not valid JSON (${errorMessage(e)})` };
  }
  if (!isRecord(raw)) return { registry: emptyHitsRegistry(), problem: 'is not a JSON object' };
  if (raw.projects !== undefined && !isRecord(raw.projects)) {
    return { registry: emptyHitsRegistry(), problem: '"projects" is not an object' };
  }
  if (raw.global !== undefined && !isRecord(raw.global)) {
    return { registry: emptyHitsRegistry(), problem: '"global" is not an object' };
  }
  const out = emptyHitsRegistry();
  if (isRecord(raw.projects)) {
    for (const [file, counts] of Object.entries(raw.projects)) {
      if (isRecord(counts)) out.projects[file] = validCounts(counts);
    }
  }
  if (isRecord(raw.global)) out.global = validCounts(raw.global);
  return { registry: out };
}

/**
 * Read the registry. For a read-only caller (the prompt hook, `lexicon
 * stats`) missing, unreadable, oversized or malformed all yield an empty one:
 * these are counters, and the safe failure mode for a counter is zero.
 * `forWrite` (a read-modify-write under the lock) throws instead whenever the
 * file exists but cannot be used, and the file is left exactly as it is: an
 * EIO read, or a hand edit that broke the JSON, read as empty, and the write
 * that followed replaced every count in the file with the few being added.
 * Every writer is best effort, so the throw only stops counting until the
 * file is fixed (`lexicon doctor` names the problem).
 */
async function readHitsRegistry(opts: StoreOptions, forWrite = false): Promise<HitsRegistry> {
  const { registry, problem } = await loadHitsRegistry(opts);
  if (forWrite && problem !== undefined) {
    throw actionableError(
      `${getHitsPath(opts)} ${problem}; left as it is and no counts were written`,
      'the lexicon itself is fine; fix or delete that hits file (rm it to start counting again), then check with: lexicon doctor',
    );
  }
  return registry;
}

/**
 * Why `hits.json` cannot be used (`is not valid JSON (...)`, `cannot be read
 * (EACCES)`, `is not a JSON object`, `is N bytes, over the ... limit`, ...),
 * or undefined when it is missing, empty or fine. With a problem the reader
 * above takes it as no counts, so every term reads as never used, and no new
 * hits are counted until it is fixed (the file is never overwritten). For
 * `lexicon doctor`.
 */
export async function hitsRegistryProblem(opts: StoreOptions = {}): Promise<string | undefined> {
  return (await loadHitsRegistry(opts)).problem;
}

/**
 * The valid counts of one `hits.json` entry, keyed by `spellingKey`: positive
 * safe integers only, so a hand-edited `1e300` (an integer to
 * `Number.isInteger`, and past every count arithmetic can still raise) is
 * dropped rather than shown and summed as a count. A key written
 * before spellingKey folded to NFC (a canonical typed with a combining accent) is
 * folded the same way, and two keys that fold together are added up, so an
 * old file keeps its counts; the next write stores the folded keys.
 */
function validCounts(counts: Record<string, unknown>): Record<string, number> {
  const entry: Record<string, number> = {};
  for (const [canonical, n] of Object.entries(counts)) {
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) continue;
    const key = spellingKey(canonical);
    // Two keys that fold together cannot add up past what a count can hold.
    entry[key] = Math.min((entry[key] ?? 0) + n, Number.MAX_SAFE_INTEGER);
  }
  return entry;
}

/**
 * This user's counts for global-scope terms, keyed by lowercased canonical.
 * Never throws; an unreadable registry reads as no counts. Like
 * `readProjectHits`, `loadLexicon` already folds these into `merged`.
 */
export async function readGlobalHits(opts: StoreOptions = {}): Promise<Record<string, number>> {
  try {
    return (await readHitsRegistry(opts)).global ?? {};
  } catch {
    return {};
  }
}

/**
 * The sidecar counts for the terms of `file`: `readProjectHits` for a project
 * file, `readGlobalHits` for the global one. Pair with `effectiveHits`.
 */
export async function readHitsFor(
  file: Pick<LexiconFile, 'path' | 'scope'>,
  opts: StoreOptions = {},
): Promise<Record<string, number>> {
  return file.scope === 'project' ? readProjectHits(file.path, opts) : readGlobalHits(opts);
}

/**
 * This user's own counts for the terms of `projectPath`, keyed by lowercased
 * canonical. Never throws; an unreadable registry reads as no counts.
 *
 * `loadLexicon` folds these into `merged` for you. Reach for this directly
 * only where a term has to stay exactly as it is on disk because it is about
 * to be written back, and the count is still needed to decide something:
 * `uninstallPack`'s "the user has used this, keep it" guard and `lexicon
 * review --never-hit` are the two.
 */
export async function readProjectHits(
  projectPath: string,
  opts: StoreOptions = {},
): Promise<Record<string, number>> {
  try {
    const registry = await readHitsRegistry(opts);
    return registry.projects[await canonicalPath(projectPath)] ?? {};
  } catch {
    return {};
  }
}

/** What `term` has actually been used: the file's committed floor plus `counts` from `readProjectHits`. */
export function effectiveHits(term: Term, counts: Record<string, number>): number {
  return (term.hits ?? 0) + (counts[spellingKey(term.canonical)] ?? 0);
}

/**
 * Forget this user's count for one canonical of `projectPath`. Called when the
 * term is removed, so re-adding it later starts from zero instead of
 * resurrecting a tally for a word that is no longer in the file. Best effort.
 */
async function dropProjectHits(projectPath: string, canonical: string, opts: StoreOptions): Promise<void> {
  try {
    const hitsPath = getHitsPath(opts);
    const key = await canonicalPath(projectPath);
    await withFileLock(hitsPath, async () => {
      const registry = await readHitsRegistry(opts, true);
      const entry = registry.projects[key];
      if (!entry || !(spellingKey(canonical) in entry)) return;
      delete entry[spellingKey(canonical)];
      await writeFileAtomic(hitsPath, formatJson(registry));
    });
  } catch {
    // bookkeeping
  }
}

/** Forget this user's count for one global canonical (the term was removed). Best effort. */
async function dropGlobalHits(canonical: string, opts: StoreOptions): Promise<void> {
  try {
    const hitsPath = getHitsPath(opts);
    await withFileLock(hitsPath, async () => {
      const registry = await readHitsRegistry(opts, true);
      if (!registry.global || !(spellingKey(canonical) in registry.global)) return;
      delete registry.global[spellingKey(canonical)];
      await writeFileAtomic(hitsPath, formatJson(registry));
    });
  } catch {
    // bookkeeping
  }
}

/**
 * Add this user's counts to the merged view, so `lexicon stats`, the
 * exporters' ordering and the stale-term suggester all still see one number
 * per term.
 *
 * Only `merged` is touched. `LoadedLexicon.project.lexicon` stays exactly what
 * `readLexiconFile` returned, which is what every read-modify-write path in
 * the codebase writes back, and `mergeLexicons` shallow-copies every term, so
 * the two cannot alias each other.
 */
async function hydrateHits(
  merged: Lexicon,
  project: LexiconFile | undefined,
  opts: LoadOptions,
  started?: Promise<HitsRegistry | undefined>,
): Promise<void> {
  if (opts.hydrateHits === false) return;
  let registry: HitsRegistry | undefined;
  try {
    registry = await (started ?? readHitsRegistry(opts));
  } catch {
    return;
  }
  if (registry === undefined) return;
  const projectCounts = project ? (registry.projects[await canonicalPath(project.path)] ?? {}) : {};
  const globalCounts = registry.global ?? {};
  if (Object.keys(projectCounts).length === 0 && Object.keys(globalCounts).length === 0) return;
  // A term the project file owns takes only the project count: `recordHits`
  // credits the project file first, so a global term of the same name was
  // never counted there and must not pick the count up, and the reverse.
  const owned = new Set(project ? project.lexicon.terms.map((t) => spellingKey(t.canonical)) : []);
  for (const term of merged.terms) {
    const key = spellingKey(term.canonical);
    const n = owned.has(key) ? projectCounts[key] : globalCounts[key];
    if (n) term.hits = (term.hits ?? 0) + n;
  }
}

// ---------------------------------------------------------------------------
// Load + merge
// ---------------------------------------------------------------------------

/**
 * Load global + project and merge them. The project file is merged ONLY when
 * it is trusted (`lexicon trust`, or `LEXICON_TRUST_ALL=1`), unless
 * `opts.includeUntrusted` is set. Otherwise the result is global-only with
 * `skippedProject` and `projectTrust` describing what was left out, so callers
 * can tell the user without ever injecting the file's contents.
 *
 * An untrusted project file that fails to parse is skipped the same way rather
 * than thrown, so a hostile or broken repo file cannot disable the global
 * lexicon in the hook.
 */
export async function loadLexicon(opts: LoadOptions = {}): Promise<LoadedLexicon> {
  const paths = resolvePaths(opts);
  // Two reads that need nothing from the global file start beside its read,
  // where each used to wait its turn: the trust gate's registry probe (a
  // project file with no registry entry is 'untrusted' whatever it holds, so
  // its bytes are never touched) and hits.json, which hydrateHits folds in
  // at the end.
  const project = paths.project;
  const gate =
    project !== undefined && opts.parseSkipped === false && !opts.includeUntrusted
      ? untrustedGate(project, opts)
      : undefined;
  // The gate is awaited only once the global read settles (or never, if that
  // read throws). A handler on a copy keeps a rejection in the meantime from
  // surfacing as an unhandled rejection; the original is still awaited below,
  // so it rejects there exactly as before.
  gate?.catch(() => undefined);
  const hits = opts.hydrateHits === false ? undefined : readHitsRegistry(opts).catch(() => undefined);
  const read = await readGlobalLexiconMaybeStale(paths.global, {
    ...(opts.staleGlobal && !opts.dryRun ? { stale: true } : {}),
    ...(opts.dryRun ? { writeBack: false } : {}),
  });
  const global = read.file;
  if (read.stale) {
    return { ...(await loadLexiconWith(global, paths, opts, gate, hits)), globalStale: true, ...(read.staleProblem !== undefined ? { globalStaleProblem: read.staleProblem } : {}) };
  }
  return loadLexiconWith(global, paths, opts, gate, hits);
}

/** loadLexicon once the global file is read. `gate`/`hits` are the reads it started early; see loadLexicon. */
async function loadLexiconWith(
  global: LexiconFile,
  paths: { global: string; project?: string },
  opts: LoadOptions,
  gate?: Promise<boolean>,
  hits?: Promise<HitsRegistry | undefined>,
): Promise<LoadedLexicon> {
  const projectPath = paths.project;
  if (!projectPath) return { merged: await hydrated(mergeLexicons(global.lexicon)), global };

  // With parseSkipped false the gate runs before the parse, on a stand-in
  // carrying the bytes just read (or their cached sha256), so an untrusted or
  // changed file costs no YAML parse. The parse that follows for a trusted
  // file is of those same bytes, and shares their hash.
  const gateFirst = opts.parseSkipped === false && !opts.includeUntrusted;
  let project: LexiconFile;
  let fresh: ProjectRead['fresh'];
  let projectTrust: TrustStatus | undefined;
  let read: ProjectBytes | undefined;
  // With no registry entry for the path the answer is 'untrusted' whatever the
  // bytes are, so neither they (up to MAX_LEXICON_BYTES) nor the parse caches
  // are read: the file is reported by path, as it would be after the read.
  // With an entry, the gate below hashes the bytes it read, never a second read.
  if (gateFirst && (await (gate ?? untrustedGate(projectPath, opts)))) {
    const probe: LexiconFile = { path: projectPath, scope: 'project', lexicon: emptyLexicon(), exists: true };
    return { merged: await hydrated(mergeLexicons(global.lexicon)), global, projectTrust: 'untrusted', skippedProject: probe };
  }
  try {
    read = await readProjectBytes(projectPath, paths.global);
    if (gateFirst && read !== undefined) {
      const probe: LexiconFile = { path: projectPath, scope: 'project', lexicon: emptyLexicon(), exists: true };
      rememberProjectBytes(probe, read);
      projectTrust = await isTrusted(probe, opts);
      if (projectTrust !== 'trusted') {
        return { merged: await hydrated(mergeLexicons(global.lexicon)), global, projectTrust, skippedProject: probe };
      }
      ({ file: project, fresh } = await projectFileOf(projectPath, read));
      shareParsedHash(probe, project);
    } else {
      ({ file: project, fresh } = await projectFileOf(projectPath, read));
    }
  } catch (err) {
    const placeholder: LexiconFile = { path: projectPath, scope: 'project', lexicon: emptyLexicon(), exists: true };
    const trust = projectTrust ?? (await isTrusted(placeholder, opts));
    if (trust === 'trusted' || opts.includeUntrusted) throw err;
    return { merged: await hydrated(mergeLexicons(global.lexicon)), global, projectTrust: trust, skippedProject: placeholder };
  }

  projectTrust ??= await isTrusted(project, opts);
  if (!opts.dryRun && projectTrust === 'trusted' && fresh) await writeProjectParseCache(project, fresh.text, paths.global, read?.mainId);
  else if (!opts.dryRun && projectTrust === 'trusted' && read?.fromSpill) {
    await promoteCacheEntry(path.join(path.dirname(paths.global), PROJECT_PARSE_CACHE_FILE_NAME), path.resolve(projectPath), read.mainId);
  }
  if (projectTrust === 'trusted' || opts.includeUntrusted) {
    const merged = mergeLexicons(global.lexicon, project.lexicon);
    await hydrateHits(merged, project, opts, hits);
    return { merged, global, project, projectTrust };
  }
  return { merged: await hydrated(mergeLexicons(global.lexicon)), global, projectTrust, skippedProject: project };

  async function hydrated(merged: Lexicon): Promise<Lexicon> {
    await hydrateHits(merged, undefined, opts, hits);
    return merged;
  }
}

/**
 * Merge a project lexicon over a global one. Project terms replace global terms
 * with the same canonical (case-insensitive) but aliases are unioned; settings
 * override per key; protectedWords are unioned.
 */
export function mergeLexicons(global: Lexicon, project?: Lexicon): Lexicon {
  const terms: Term[] = global.terms.map((t) => ({ ...t, aliases: [...t.aliases], scope: t.scope ?? 'global' }));
  if (project) {
    // The first term holding each canonical (spellingKey's key), so a
    // project term finds its global counterpart without a scan: a findIndex
    // per project term cost a 2000-term global and 200-term project merge
    // about 40 ms of every prompt, plus the garbage of the lowercased copies.
    const firstByKey = new Map<string, number>();
    terms.forEach((t, i) => {
      const k = spellingKey(t.canonical);
      if (!firstByKey.has(k)) firstByKey.set(k, i);
    });
    for (const pt of project.terms) {
      const key = spellingKey(pt.canonical);
      const idx = firstByKey.get(key) ?? -1;
      const replacement: Term = { ...pt, scope: pt.scope ?? 'project' };
      if (idx === -1) {
        firstByKey.set(key, terms.length);
        terms.push({ ...replacement, aliases: [...pt.aliases] });
      } else {
        replacement.aliases = dedupeAliases([...pt.aliases, ...terms[idx].aliases], pt.canonical);
        terms[idx] = replacement;
      }
    }
  }
  const settings = mergeSettings(global.settings, project?.settings);
  const merged: Lexicon = { version: 1, terms };
  if (settings) merged.settings = settings;
  return merged;
}

function mergeSettings(
  global?: LexiconSettings,
  project?: LexiconSettings,
): LexiconSettings | undefined {
  if (!global && !project) return undefined;
  const out: LexiconSettings = { ...(global ?? {}), ...(project ?? {}) };
  const protectedWords = dedupeCaseInsensitive([
    ...(global?.protectedWords ?? []),
    ...(project?.protectedWords ?? []),
  ]);
  if (protectedWords.length > 0) out.protectedWords = protectedWords;
  else delete out.protectedWords;
  return out;
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

/**
 * Thrown when a write would target an existing project lexicon that the user
 * has not approved (or that changed since they did). Writing would read the
 * unreviewed file, merge into it and re-pin the whole thing as trusted, which
 * launders a hostile repo file into the model's context.
 */
export class ProjectTrustError extends Error {
  readonly path: string;
  readonly status: Exclude<TrustStatus, 'trusted'>;

  constructor(projectPath: string, status: Exclude<TrustStatus, 'trusted'>) {
    const why = status === 'changed' ? 'has changed since it was trusted' : 'is untrusted';
    super(
      `project lexicon at ${projectPath} ${why}; review it and run \`lexicon trust\` first, or write to the global lexicon instead`,
    );
    this.name = 'ProjectTrustError';
    this.path = projectPath;
    this.status = status;
  }
}

/**
 * True for a `ProjectTrustError` (a project-scope write refused because the
 * repo's .lexicon.yaml is unreviewed). Duck-typed by name rather than with
 * `instanceof`, so it still holds when a caller is running against a mocked
 * core or a second copy of this package.
 */
export function isProjectTrustError(err: unknown): boolean {
  return err instanceof Error && err.name === 'ProjectTrustError';
}

/**
 * Gate for every project-scope write. A file that does not exist yet may be
 * created (the user is authoring it, and writeAndTrust pins it). An existing
 * file must already be 'trusted' (registry match, LEXICON_TRUST_ALL, or inside
 * the global config dir); 'untrusted' and 'changed' throw before anything is
 * read or merged. Callers that must never throw (recordHits) skip the file
 * instead of calling this.
 */
async function assertProjectWritable(projectPath: string, opts: StoreOptions): Promise<void> {
  if (!existsSync(projectPath)) return;
  const status = await isTrusted(
    { path: projectPath, scope: 'project', lexicon: emptyLexicon(), exists: true },
    opts,
  );
  if (status !== 'trusted') throw new ProjectTrustError(projectPath, status);
}

/**
 * The gate again, inside the write lock, on the very object about to be
 * merged into and re-pinned: `isTrusted` hashes the bytes `readLexiconFile`
 * parsed. `assertProjectWritable` runs before the lock and reads the file a
 * second time, so a file rewritten in between (a `git pull`, a sync client,
 * anyone else who can write the repo), or one created where there was none,
 * was merged with the caller's edit and pinned as trusted. A file that does
 * not exist is still writable (the caller is creating it).
 */
async function assertParsedProjectWritable(file: LexiconFile, opts: StoreOptions): Promise<void> {
  if (file.scope !== 'project' || !file.exists) return;
  const status = await isTrusted(file, opts);
  if (status !== 'trusted') throw new ProjectTrustError(file.path, status);
}

/**
 * True when a project-scope write from `opts` would land in a project file
 * the user has already trusted: it exists and reads 'trusted' (registry
 * match, LEXICON_TRUST_ALL, or inside the global config dir). False for a
 * file that does not exist yet and for one that is untrusted or changed.
 *
 * The MCP tools ask this before a write: a trusted file takes the edit and
 * keeps its pin refreshed, as for any user edit, while anything else is
 * written with `leaveUntrusted`, because a model relaying a request is not
 * the user reviewing a project file. Checked outside the write lock; a file
 * that changes trust in between fails closed (the gate refuses a file that
 * is no longer trusted, and an unpinned write never pins).
 */
export async function projectWriteTrusted(opts: StoreOptions = {}): Promise<boolean> {
  const projectPath = projectWritePath(opts);
  if (!existsSync(projectPath)) return false;
  const status = await isTrusted({ path: projectPath, scope: 'project', lexicon: emptyLexicon(), exists: true }, opts);
  return status === 'trusted';
}

/** Options `addTerm` and `addTerms` share. */
export type AddTermOptions = StoreOptions & {
  scope?: TermScope;
  merge?: boolean;
  /**
   * Aliases for a term this call creates with none of its own (the callers'
   * `suggestAliases` fallback). Ignored when the term already exists, so
   * adding a never word, phonetic, category or notes appends nothing.
   */
  defaultAliases?: readonly string[];
  /**
   * Write a project file without registering it as trusted, for a write
   * the user has not reviewed (an MCP tool writing a project file that is
   * not trusted yet, where a model chose the names). Nothing is pinned, so the trust gate has nothing to protect and
   * an existing untrusted or changed file may be written too; a file that
   * was trusted reads as 'changed' afterwards. Either way it is merged only
   * after the user runs `lexicon trust`. Ignored for the global file.
   */
  leaveUntrusted?: boolean;
};

/**
 * `term` with a trimmed canonical, deduped aliases and deduped never and
 * context words; throws on an empty canonical or a blank entry of any of them
 * (see assertNoBlankTermEntries).
 */
async function prepareIncoming(term: Term): Promise<Term> {
  const trimmed = term.canonical.trim();
  if (!trimmed) {
    throw Object.assign(new InputError('canonical must not be empty'), {
      nextStep: 'pass the intended spelling: lexicon add <canonical> [alias ...], or add_term { canonical } over MCP',
    });
  }
  assertNoBlankTermEntries(term);
  // Cleaned as the schema cleans them on the next read (stripInvisible, then
  // trim), so `Ash\u200bler` is a duplicate of `Ashler` and the file never
  // holds a character its next read drops. A canonical of invisible
  // characters only is left for assertTermFields to refuse.
  const canonical = clean(trimmed) || trimmed;
  const prepared: Term = { ...term, canonical, aliases: dedupeAliases((term.aliases ?? []).map(clean), canonical) };
  if (typeof term.phonetic === 'string') prepared.phonetic = clean(term.phonetic);
  if (typeof term.notes === 'string') prepared.notes = clean(term.notes);
  // A never word in the wrong case or with spaces around it once is still one word.
  const never = dedupeCaseInsensitive((term.never ?? []).map(clean));
  if (never.length > 0) prepared.never = never;
  else delete prepared.never;
  // A context word gates on tokens around a match, so it too is stored the way
  // the matcher folds it (the never rule above).
  const context = dedupeCaseInsensitive((term.context ?? []).map(clean));
  if (context.length > 0) prepared.context = context;
  else delete prepared.context;
  await assertTermFields(prepared);
  return prepared;
}

/** `s` as the schema reads a word: invisible characters removed, then trimmed. Non-strings pass through for the schema to refuse. */
function clean(s: string): string {
  return typeof s === 'string' ? stripInvisible(s).trim() : s;
}

/**
 * Refuse a term the lexicon schema would refuse, naming the field the caller
 * passed. The write checks the whole file it produces, so an 81-character
 * alias used to fail there as `Refusing to write lexicon at <path>: Invalid
 * lexicon: - terms[13].aliases[0]: must be at most 80 characters`, an index
 * into the file the caller never saw and no word on what to change.
 */
function termListField(term: Term, field: string): readonly string[] | undefined {
  if (field === 'aliases') return term.aliases;
  if (field === 'never') return term.never;
  if (field === 'context') return term.context;
  return undefined;
}

/** The step for a term the schema refuses. */
function fieldsNextStep(count: number): string {
  return `change the ${count === 1 ? 'field' : 'fields'} named above and run it again (lexicon add --help shows what each field takes; over MCP, call the tool again with the corrected value)`;
}

async function assertTermFields(term: Term): Promise<void> {
  const { parseLexicon } = await schemaModule();
  try {
    parseLexicon({ version: 1, terms: [term] });
  } catch (err) {
    const issues = errorMessage(err)
      .split('\n')
      .map((line) => /^\s*-\s*terms\[0\]\.(.*)$/.exec(line)?.[1])
      .filter((issue): issue is string => issue !== undefined)
      .map((issue) => {
        // A list entry's index is into the deduplicated list, so name the entry too.
        const at = /^(aliases|never|context)\[(\d+)\]/.exec(issue);
        const value = at ? termListField(term, at[1])?.[Number(at[2])] : undefined;
        if (value === undefined) return issue;
        const shown = showTermEntry(value.length > 24 ? `${value.slice(0, 24)}...` : value);
        return issue.replace(/^[^:]+/, (field) => `${field} (${shown})`);
      });
    if (issues.length === 0) throw err;
    const fix = issues.length === 1 ? 'fix that field' : 'fix those fields';
    throw Object.assign(new InputError(`term not added: ${issues.join('; ')}. Nothing was written; ${fix} and try again.`), {
      nextStep: fieldsNextStep(issues.length),
    });
  }
}

/** Apply one prepared term to the in-memory `file` exactly as `addTerm` does; no IO. */
function mergeTermInto(file: LexiconFile, incoming: Term, scope: TermScope, opts: AddTermOptions): { term: Term; created: boolean; unchanged?: true } {
  const canonical = incoming.canonical;
  const existing = findTerm(file.lexicon, canonical);
  if (existing && opts.merge !== false) {
    const before = JSON.stringify(existing);
    existing.aliases = dedupeAliases([...existing.aliases, ...incoming.aliases], existing.canonical);
    existing.phonetic ??= incoming.phonetic;
    existing.category ??= incoming.category;
    existing.notes ??= incoming.notes;
    existing.caseSensitive ??= incoming.caseSensitive;
    if (incoming.never?.length) {
      existing.never = dedupeCaseInsensitive([...(existing.never ?? []), ...incoming.never]);
    }
    if (incoming.context?.length) {
      existing.context = dedupeCaseInsensitive([...(existing.context ?? []), ...incoming.context]);
    }
    // Every alias, never-word and field was already there: say so, rather than "merged".
    return JSON.stringify(existing) === before ? { term: existing, created: false, unchanged: true } : { term: existing, created: false };
  }

  if (existing) {
    // merge === false: replace outright, keeping the original creation time.
    const replaced: Term = {
      ...incoming,
      scope,
      source: incoming.source ?? 'user',
      createdAt: existing.createdAt ?? incoming.createdAt ?? new Date().toISOString(),
    };
    const idx = file.lexicon.terms.indexOf(existing);
    file.lexicon.terms[idx] = replaced;
    return { term: replaced, created: false };
  }

  // A generated alias that is one of the term's never words would be blocked
  // by it (see assertNoNeverAliasClash), so it is not offered at all.
  const neverKeys = new Set((incoming.never ?? []).map(spellingKey));
  const created: Term = {
    ...incoming,
    ...(incoming.aliases.length === 0 && opts.defaultAliases?.length
      ? { aliases: dedupeAliases(opts.defaultAliases.filter((a) => !neverKeys.has(spellingKey(a))), canonical) }
      : {}),
    scope,
    source: incoming.source ?? 'user',
    createdAt: incoming.createdAt ?? new Date().toISOString(),
  };
  file.lexicon.terms.push(created);
  return { term: created, created: true };
}

export async function addTerm(
  term: Term,
  opts: AddTermOptions = {},
): Promise<{ file: LexiconFile; term: Term; created: boolean; unchanged?: true }> {
  const scope: TermScope = opts.scope ?? 'global';
  // The trust gate stays ahead of every other check, as it was when this
  // resolved the file rather than the path.
  const targetPath = await resolveScopeWritePath(scope, opts);
  const incoming = await prepareIncoming(term);

  // Read, edit and write inside one lock: a concurrent add that read the same
  // file before this one wrote would otherwise rename its own copy over the
  // top and take the new term with it.
  const apply = async () => {
    const file = await readLexiconFileForWrite(targetPath, scope);
    if (!opts.leaveUntrusted) await assertParsedProjectWritable(file, opts);
    assertNoNeverAliasClash(file, incoming, opts);
    const result = mergeTermInto(file, incoming, scope, opts);
    await writeAddedFile(file, opts);
    return { file, ...result };
  };
  return opts.dryRun ? apply() : withLexiconLock(targetPath, apply);
}

/**
 * Refuse an add that makes one spelling both an alias and a never word of the
 * same term. The matcher checks a term's never words before its aliases, so
 * such an alias is never applied, while the add answered success and listed
 * it (`lexicon add Wex wexx --never wexx`, or `learn wexx Wex` on a term that
 * never rewrites `wexx`). Only a clash this call brings in is refused: a file
 * that already holds one (a hand edit) is still written to, and a replacing
 * write (`merge: false`, the recase `learn` does) carries the term as it is.
 */
function assertNoNeverAliasClash(file: LexiconFile, incoming: Term, opts: AddTermOptions): void {
  if (opts.merge === false) return;
  const existing = findTerm(file.lexicon, incoming.canonical);
  const never = new Set([...(existing?.never ?? []), ...(incoming.never ?? [])].map(spellingKey));
  const aliases = new Set([...(existing?.aliases ?? []), ...incoming.aliases].map(spellingKey));
  const clash = incoming.aliases.find((a) => never.has(spellingKey(a))) ?? (incoming.never ?? []).find((w) => aliases.has(spellingKey(w)));
  if (clash === undefined) return;
  const canonical = existing?.canonical ?? incoming.canonical;
  throw Object.assign(
    new InputError(
      `term not added: "${clash}" would be both an alias and a never word of "${canonical}", ` +
        'and a never word stops every correction of that spelling to the term, so the alias would never apply; drop it from one of the two',
    ),
    {
      nextStep:
        `keep one of the two: leave "${clash}" out of this command, or first take it off the term ` +
        `(an alias: lexicon remove ${shellWord(canonical)} --alias ${shellWord(clash)}; a never word: delete it from the file with lexicon edit)`,
    },
  );
}

/**
 * `addTerm` for several terms into one file: the same trust gate, merge rules
 * and lock, but one read and one write for the whole batch. Each term is
 * applied in order to the document the previous one produced, so the result
 * is what calling `addTerm` once per term would have written. Every canonical
 * is checked before anything is written. Used by `installLoadedPack`: one
 * read-parse-write per term made an 82-term pack take seconds, since each
 * write re-parses the whole file to edit it in place and to check it reads back.
 */
export async function addTerms(
  terms: readonly Term[],
  opts: AddTermOptions = {},
): Promise<{ file: LexiconFile; results: { term: Term; created: boolean; unchanged?: true }[] }> {
  const scope: TermScope = opts.scope ?? 'global';
  const targetPath = await resolveScopeWritePath(scope, opts);
  const incoming = await Promise.all(terms.map(prepareIncoming));
  const apply = async () => {
    const file = await readLexiconFileForWrite(targetPath, scope);
    if (!opts.leaveUntrusted) await assertParsedProjectWritable(file, opts);
    const results = incoming.map((t) => mergeTermInto(file, t, scope, opts));
    if (results.length > 0) await writeAddedFile(file, opts);
    return { file, results };
  };
  return opts.dryRun ? apply() : withLexiconLock(targetPath, apply);
}

async function writeAddedFile(file: LexiconFile, opts: AddTermOptions): Promise<void> {
  if (opts.dryRun) {
    // A valid incoming term can overflow the merged alias/never or document
    // limits. Check the same final bytes and committed hits as a real write.
    await prepareLexiconWrite(file);
    return;
  }
  return opts.leaveUntrusted ? writeLexiconFile(file) : writeAndTrust(file, opts);
}

/**
 * Write a lexicon file and, for a project file, register it as trusted: the
 * user (or an agent acting on their explicit add/harvest request) just wrote
 * it, which is the same judgment `lexicon trust` records. Only reached for a
 * file that was new or already trusted (see assertProjectWritable), so this
 * re-pins the user's own edit and never blesses pre-existing untrusted
 * content. Global files need no trust entry.
 */
async function writeAndTrust(file: LexiconFile, opts: StoreOptions): Promise<void> {
  await writeLexiconFile(file);
  // Pin the bytes this write produced; a file rewritten by someone else since
  // is left unpinned (and so untrusted) rather than blessed.
  if (file.scope === 'project') {
    await trustProject(file.path, { ...opts, expectedSha256: await recalledParsedHash(file) });
    // Now that the trust entry says what the hook will merge.
    await refreshIndexCache(file, opts);
  }
}

/**
 * Remove `canonical` from the first file that holds it (project, then global,
 * or just the requested scope). Throws ProjectTrustError when the term lives
 * in an untrusted/changed project file: rewriting that file would look like a
 * user edit and must not happen until the user has reviewed it.
 */
export async function removeTerm(
  canonical: string,
  opts: StoreOptions & { scope?: TermScope } = {},
): Promise<boolean> {
  for (const target of candidatePaths(opts, opts.scope)) {
    const apply = async () => {
      const file = await readLexiconFileForWrite(target.path, target.scope);
      if (!file.exists) return false;
      const remaining = file.lexicon.terms.filter((t) => !sameSpelling(t.canonical, canonical));
      if (remaining.length === file.lexicon.terms.length) return false;
      await assertParsedProjectWritable(file, opts);
      if (opts.dryRun) return true;
      file.lexicon.terms = remaining;
      await writeLexiconFile(file);
      if (file.scope === 'project') {
        // The user's own edit must not flip an already-trusted file to 'changed'.
        await refreshTrust(file.path, { ...opts, expectedSha256: await recalledParsedHash(file) });
        // The term is gone; so is this user's tally for it, or re-adding the
        // word later would inherit a count it never earned.
        await dropProjectHits(file.path, canonical, opts);
        await refreshIndexCache(file, opts);
      } else {
        await dropGlobalHits(canonical, opts);
      }
      return true;
    };
    const removed = await (opts.dryRun ? apply() : withLexiconLock(target.path, apply));
    if (removed) return true;
  }
  return false;
}

/** One loaded lexicon file that holds a term: its scope and path. */
export interface TermHolder {
  scope: TermScope;
  path: string;
}

/**
 * Every loaded file (project first, then global) whose terms include
 * `canonical`, compared case-insensitively as the store does. Only the
 * trusted, merged files are searched: `skippedProject` is never read here.
 * removeTerm edits one file, so a caller that removed a term uses this to
 * name a copy left in the other file instead of reporting it gone.
 */
export function termHolders(loaded: Pick<LoadedLexicon, 'global' | 'project'>, canonical: string): TermHolder[] {
  const holds = (file: LexiconFile | undefined): file is LexiconFile =>
    file?.lexicon.terms.some((t) => sameSpelling(t.canonical, canonical)) === true;
  return [loaded.project, loaded.global].filter(holds).map((f) => ({ scope: f.scope, path: f.path }));
}

/**
 * The skipped (untrusted or changed) project file, when its terms include
 * `canonical` (case-insensitive). Only a yes or no comes out of the untrusted
 * content: the result is the file's path and trust status, never a term.
 * A removal reports it because that copy wins the merge once the user trusts
 * the file, and it is never edited here: `removeTerm` refuses the file.
 */
export function untrustedTermHolder(
  loaded: Pick<LoadedLexicon, 'skippedProject' | 'projectTrust'>,
  canonical: string,
): { path: string; trust: 'untrusted' | 'changed' } | undefined {
  const skipped = loaded.skippedProject;
  if (!skipped || !skipped.lexicon.terms.some((t) => sameSpelling(t.canonical, canonical))) return undefined;
  return { path: skipped.path, trust: loaded.projectTrust === 'changed' ? 'changed' : 'untrusted' };
}

/**
 * The skipped (untrusted or changed) project file, when its copy of
 * `canonical` holds `alias` (both case-insensitive). The alias counterpart of
 * `untrustedTermHolder`: path and trust only, never a term. `remove --alias`
 * and `remove_term` with `alias` report it, because that copy keeps the
 * correction alive once the user trusts the file, and `removeAlias` never
 * edits it.
 */
export function untrustedAliasHolder(
  loaded: Pick<LoadedLexicon, 'skippedProject' | 'projectTrust'>,
  canonical: string,
  alias: string,
): { path: string; trust: 'untrusted' | 'changed' } | undefined {
  const skipped = loaded.skippedProject;
  const drop = spellingKey(alias);
  const term = skipped?.lexicon.terms.find((t) => sameSpelling(t.canonical, canonical));
  if (!skipped || !drop || !term || !term.aliases.some((a) => spellingKey(a) === drop)) return undefined;
  return { path: skipped.path, trust: loaded.projectTrust === 'changed' ? 'changed' : 'untrusted' };
}

/** What `removeAlias` changed: the term as it now reads, and every file it was dropped from. */
export interface RemoveAliasResult {
  /** The edited term (from the first file edited: project before global). */
  term: Term;
  /** Each file the alias was removed from, as written. */
  files: LexiconFile[];
}

/**
 * Drop one alias from one term, keeping the term and everything else on it.
 * Matching is case-insensitive for both the canonical and the alias.
 *
 * Without a scope the alias is removed from every file whose copy of the term
 * holds it (project, then global): the merged lexicon unions aliases across
 * both, so removing it from only one would leave the correction in place.
 * With a scope only that file is touched. Each file is edited inside its own
 * lock; a project file must already be trusted (ProjectTrustError otherwise,
 * thrown before anything is written) and is re-pinned after the edit, as
 * removeTerm does.
 *
 * Throws when the alias is empty or is the canonical spelling itself, when no
 * searched file holds the term, and when the term holds no such alias.
 */
export async function removeAlias(
  canonical: string,
  alias: string,
  opts: StoreOptions & { scope?: TermScope } = {},
): Promise<RemoveAliasResult> {
  const wanted = canonical.trim();
  const drop = alias.trim();
  if (!wanted) throw new InputError('canonical must not be empty');
  if (!drop) throw new InputError('alias must not be empty');
  if (sameSpelling(wanted, drop)) {
    throw Object.assign(new InputError(`"${drop}" is the canonical spelling of "${wanted}", not an alias; remove the term instead`), {
      nextStep: 'remove the whole term instead: lexicon remove <canonical>',
    });
  }

  let termFound = false;
  let firstTerm: Term | undefined;
  const files: LexiconFile[] = [];
  for (const target of candidatePaths(opts, opts.scope)) {
    const apply = async () => {
      const file = await readLexiconFileForWrite(target.path, target.scope);
      if (!file.exists) return;
      const term = findTerm(file.lexicon, wanted);
      if (!term) return;
      termFound = true;
      const remaining = term.aliases.filter((a) => spellingKey(a) !== spellingKey(drop));
      if (remaining.length === term.aliases.length) return;
      await assertParsedProjectWritable(file, opts);
      term.aliases = remaining;
      if (opts.dryRun) {
        files.push(file);
        firstTerm ??= term;
        return;
      }
      await writeLexiconFile(file);
      // The user's own edit must not flip an already-trusted file to 'changed'.
      if (file.scope === 'project') {
        await refreshTrust(file.path, { ...opts, expectedSha256: await recalledParsedHash(file) });
        await refreshIndexCache(file, opts);
      }
      files.push(file);
      firstTerm ??= term;
    };
    await (opts.dryRun ? apply() : withLexiconLock(target.path, apply));
  }
  if (firstTerm) return { term: firstTerm, files };
  const where = opts.scope ? `the ${opts.scope} lexicon` : 'the global or project lexicon';
  if (!termFound) {
    throw Object.assign(new InputError(`no term "${wanted}" in ${where}`), {
      nextStep: `check the exact canonical spelling: lexicon list --query "${wanted}" (over MCP: list_terms { query })`,
    });
  }
  throw Object.assign(new InputError(`"${drop}" is not an alias of "${wanted}" in ${where}`), {
    nextStep: `lexicon list --query "${wanted}" shows its aliases; pass one of those, or remove the whole term: lexicon remove "${wanted}"`,
  });
}

/**
 * `recordHits`' options: `StoreOptions` plus the `loaded` load and
 * `lockTimeoutMs` bound below.
 */
export interface RecordHitsOptions extends StoreOptions {
  loaded?: Pick<LoadedLexicon, 'global' | 'project' | 'projectTrust'>;
  /**
   * Give up on `hits.json`'s lock after this long (default
   * DEFAULT_LOCK_TIMEOUT_MS). The prompt hook passes a short one: its
   * process cannot exit while this waits, and a held lock kept it alive for
   * ten seconds, past the plugin's own hook timeout.
   */
  lockTimeoutMs?: number;
}

/**
 * Count one use of each canonical. Never throws.
 *
 * Every count lands in the per-user sidecar (`hits.json`); no lexicon file is
 * written. A project-scope term is counted under its project file, which is
 * read (to learn which canonicals it owns, and that it is trusted) and never
 * written: the file a team commits stops changing under them, the trust pin
 * over its sha256 stops being invalidated by other people's dictation, and
 * nobody's usage pattern ends up in a public repository. Everything else is
 * counted under `global`, and only for a term the global file actually holds,
 * so a stray canonical (one from an unreviewed project file, say) is never
 * recorded as in use.
 *
 * Without `loaded` an untrusted or changed project file is never parsed:
 * trust is checked from the registry and the file's sha256 first.
 *
 * Pass `loaded` (the `loadLexicon` result the canonicals came from) and
 * neither file is read again: the prompt hook does, because it calls this on
 * every matching prompt, and re-parsing (and, before this, rewriting and
 * backing up) the user's whole YAML file for a counter was most of its time.
 */
export async function recordHits(
  canonicals: string[],
  opts: RecordHitsOptions = {},
): Promise<void> {
  try {
    if (canonicals.length === 0) return;
    const counts = new Map<string, number>();
    for (const c of canonicals) {
      const key = spellingKey(c);
      if (!key) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    if (counts.size === 0) return;

    const paths = resolvePaths(opts);
    let projectFile: LexiconFile | undefined;
    if (opts.loaded) {
      // Only a trusted project file was merged, so only it can have produced a hit.
      if (opts.loaded.project && opts.loaded.projectTrust === 'trusted') projectFile = opts.loaded.project;
    } else if (paths.project && existsSync(paths.project)) {
      // Hits only come from merged terms, so an untrusted project file cannot
      // have produced any; skip it silently (this function never throws, so it
      // cannot use assertProjectWritable) and never auto-trust it here. Trust
      // is checked before the parse, so an untrusted or changed file is never
      // parsed, then again on the bytes parsed, which may have changed since.
      const probe: LexiconFile = { path: paths.project, scope: 'project', lexicon: emptyLexicon(), exists: true };
      if ((await isTrusted(probe, opts)) === 'trusted') {
        const file = await readLexiconFile(paths.project, 'project');
        if (file.exists && (await isTrusted(file, opts)) === 'trusted') projectFile = file;
      }
    }
    let project: { key: string; counts: Map<string, number> } | undefined;
    if (projectFile) {
      const mine = new Map<string, number>();
      for (const term of projectFile.lexicon.terms) {
        const key = spellingKey(term.canonical);
        const n = counts.get(key);
        if (n === undefined) continue;
        mine.set(key, n);
        // Project file is consulted first; do not double-count in global.
        counts.delete(key);
      }
      if (mine.size > 0) project = { key: await canonicalPath(projectFile.path), counts: mine };
    }
    if (counts.size > 0) {
      const globalFile = opts.loaded?.global ?? (await readLexiconFile(paths.global, 'global'));
      const owned = new Set(globalFile.lexicon.terms.map((t) => spellingKey(t.canonical)));
      for (const key of [...counts.keys()]) if (!owned.has(key)) counts.delete(key);
    }
    if (!project && counts.size === 0) return;

    // A lock we cannot get lands in the catch below, which is the right trade
    // here and nowhere else (a lost hit count is bookkeeping; a lost term is
    // not).
    const hitsPath = getHitsPath(opts);
    await withFileLock(hitsPath, async () => {
      const registry = await readHitsRegistry(opts, true);
      if (project) {
        const entry = { ...(registry.projects[project.key] ?? {}) };
        for (const [canonical, n] of project.counts) entry[canonical] = (entry[canonical] ?? 0) + n;
        registry.projects[project.key] = entry;
      }
      if (counts.size > 0) {
        const global = { ...(registry.global ?? {}) };
        for (const [canonical, n] of counts) global[canonical] = (global[canonical] ?? 0) + n;
        registry.global = global;
      }
      // writeFileAtomic makes the directory (and the lock above already did).
      await writeFileAtomic(hitsPath, formatJson(registry));
    }, opts.lockTimeoutMs !== undefined ? { timeoutMs: opts.lockTimeoutMs } : undefined);
  } catch {
    // best effort by contract
  }
}

/**
 * Bump `hits` for the distinct canonicals `result` rewrote to, without
 * waiting for the write: a slow disk must not stall the caller's output or
 * exit (the clipboard daemon's poll loop, the prompt hook's process).
 * `recordHits` is best-effort by contract; `onError` only sees a rejecting
 * call (a mocked or future implementation) and is how each caller logs.
 * The returned promise settles when the write has landed: a caller that
 * force-exits (the stdio MCP server) can track and drain it first.
 */
export function recordHitsInBackground(
  result: Pick<NormalizeResult, 'replacements'>,
  opts: RecordHitsOptions,
  onError: (err: unknown) => void,
): Promise<void> {
  const canonicals = [...new Set(result.replacements.map((r) => r.canonical))];
  if (canonicals.length === 0) return Promise.resolve();
  // `loaded` (the load the corrections came from) spares recordHits reading
  // both lexicon files again, and it holds a project file only when trusted.
  return recordHits(canonicals, opts).catch(onError);
}

export function findTerm(lexicon: Lexicon, canonical: string): Term | undefined {
  return lexicon.terms.find((t) => sameSpelling(t.canonical, canonical));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * The path a scoped write targets. For project scope the trust gate runs here,
 * before the file is locked or read, unless `opts.leaveUntrusted` says the
 * write will not pin the file.
 *
 * Exported because a caller that performs several writes as one operation has
 * to lock the same path this resolves, and resolving it a second way would be
 * a second chance to disagree. `installPack` is the case: it adds every term
 * and then rewrites `settings.packs`, and those have to be one transaction.
 */
export async function resolveScopeWritePath(scope: TermScope, opts: StoreOptions & { leaveUntrusted?: boolean }): Promise<string> {
  if (scope === 'global') return resolveGlobalPath(opts);
  const projectPath = projectWritePath(opts);
  // An unpinned write has no trust to protect (see addTerm's leaveUntrusted).
  if (!opts.leaveUntrusted) await assertProjectWritable(projectPath, opts);
  return projectPath;
}

/** The project file a project-scope write targets: the one found by the walk, else `.lexicon.yaml` at the git root. */
function projectWritePath(opts: StoreOptions): string {
  return resolvePaths(opts).project ?? defaultProjectPath(opts.cwd ?? process.cwd());
}

/**
 * Files to search for a term: project first (if any), then global; or just the
 * requested scope. Paths only, because each one is read inside its own lock
 * rather than all of them up front.
 */
function candidatePaths(opts: StoreOptions, scope?: TermScope): { path: string; scope: TermScope }[] {
  const paths = resolvePaths(opts);
  if (scope === 'global') return [{ path: paths.global, scope: 'global' }];
  if (scope === 'project') return paths.project ? [{ path: paths.project, scope: 'project' }] : [];
  const targets: { path: string; scope: TermScope }[] = [];
  if (paths.project) targets.push({ path: paths.project, scope: 'project' });
  targets.push({ path: paths.global, scope: 'global' });
  return targets;
}

/** Trim, drop empties and anything equal to the canonical, dedupe case-insensitively and under NFC (first spelling wins). */
export function dedupeAliases(aliases: string[], canonical: string): string[] {
  const canon = spellingKey(canonical);
  return dedupeCaseInsensitive(aliases).filter((a) => spellingKey(a) !== canon);
}

