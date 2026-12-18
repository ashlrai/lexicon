import { dryRunPlan } from './dry-run-plan.js';
/**
 * The term-management commands -- init, add, remove, list, normalize, harvest,
 * export, path. The other commands live in their own `cmd-*.ts` modules and
 * are imported from there: every command here loads this module, so a static
 * import of another command's handler is startup time `list` and `add` pay
 * (tests/cli-commands-static-imports.test.ts keeps them out).
 *
 * ---------------------------------------------------------------------------
 * Conventions
 * ---------------------------------------------------------------------------
 * Seven waves of parallel work left this tree with several ways of doing each
 * of the following. These are the ones the majority already used, and the ones
 * every module now follows. Prefer them over inventing a variant.
 *
 * 1. HANDLER SHAPE. `run<Command>(args..., opts, io, deps?) => Promise<number>`.
 *    `opts` is the already-parsed CLI options (an interface extending
 *    `CommonOptions`, one JSDoc line per field). `io` is the output sink.
 *    `deps` is optional collaborator injection for tests, every field optional
 *    with a documented default -- never a required parameter, so production
 *    callers write `runThing(opts, io)`.
 *
 * 2. REGISTRATION. Each `cmd-*.ts` exports `register<Area>Commands(program)`
 *    that does nothing but wire commander to the handlers. index.ts calls it.
 *    No behaviour in index.ts, no commander types in a handler.
 *
 * 3. FAILURE. Handlers return an exit code; they do not call `process.exit`.
 *    A user-facing failure is one stderr line and code 1: `return fail(io, err)`
 *    (io.ts). Throw an `Error` only for a programming/usage error the top-level
 *    wiring should report -- and never print and exit from inside a handler.
 *    Under `--json` a failure also prints `{ ok: false, error, nextStep? }` on
 *    stdout: `fail(io, err, opts.json)`, `refuse(io, opts.json, message)` for
 *    one that is not an exception, and index.ts does it for a thrown error.
 *
 * 4. SUCCESS. Human output goes to stdout via `line(io, ...)`; `--json` prints
 *    `JSON.stringify(value)` and nothing else. Warnings that do not
 *    fail the command (a skipped project lexicon) go to stderr.
 *
 * 5. UNTRUSTED TEXT. Anything not from a string literal in this repo -- paths,
 *    canonicals, aliases, notes, harvest evidence, error text quoting any of
 *    those -- goes through `safe()` (single line) or `safeLines()` (multi).
 *    `renderTable` does it per cell. See io.ts.
 *
 * 6. FILESYSTEM. Async `node:fs/promises` everywhere; `existsSync` only where
 *    a synchronous answer is genuinely required (doctor's check table, CLI
 *    entry resolution). A file this tool owns and rewrites is written with
 *    `writeFileAtomic` (util/atomic.ts); a JSON config it shares with another
 *    tool is merged with `readJsonFile` / `writeJsonFile` (util/json.ts),
 *    never clobbered.
 *
 * 7. SHARED HELPERS. Terminal-facing ones in io.ts, everything else in
 *    src/util/ (`errorMessage`, `isRecord`, `findOnPath`, ...). If you find
 *    yourself writing a second copy of one, import it instead.
 */
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
// Leaf modules, not '../core/index.js': commands.ts is the eager graph of
// every term command, and the barrel's `export *` graph (exporters,
// importers, packs, registry, pending, ...) is evaluated wherever the barrel
// is instantiated -- for `lexicon list` that was most of the bundle's payload.
import { DEMO_LEXICON, isEmptyLexicon } from '../core/demo.js';
import { commandLine } from '../core/shell.js';
import { TERM_CATEGORIES, emptyLexicon } from '../core/types.js';
import {
  addTerm,
  defaultProjectPath,
  isProjectTrustError,
  loadLexicon,
  removeAlias,
  removeTerm,
  resolvePaths,
  termHolders,
  untrustedAliasHolder,
  untrustedTermHolder,
  withLexiconLock,
  writeLexiconFile,
  loadMatcherIndex,
  INDEX_CACHE_FILE_NAME,
} from '../core/store.js';
import { conflictNote, unchangedTermNote } from '../core/conflict-note.js';
import { diffSummary, normalize, normalizeWithIndex } from '../core/normalize.js';
import { buildIndex } from '../core/matcher/build.js';
import {
  emptyLexiconNote,
  noTermMatchesNote,
  noTermsYet,
  offsetPastEndNote,
  onlyUntrustedTerms,
  pageTermList,
} from '../core/notes.js';
import { spellingConflicts } from '../core/learn.js';
import { suggestAliases } from '../core/suggest.js';
import {
  TrustRegistryUnreadableError,
  getTrustPath,
  isTrusted,
  trustProject,
  trustRegistryProblem,
} from '../core/trust.js';
import { spellingKey } from '../core/spellings.js';
import type { LexiconFile, LoadedLexicon, NormalizeOptions, Term, TermCategory, TermScope } from '../core/types.js';
import type { RemoveAliasResult } from '../core/store.js';
import {
  bold,
  CliRefusal,
  conflictLine,
  debugStack,
  dim,
  emptyCanonical,
  ensureNewline,
  errorNextStep,
  green,
  jsonError,
  jsonOk,
  line,
  parseCategory,
  parseIntOption,
  parseOffsetOption,
  plural,
  PROJECT_TRUST_NEXT_STEP,
  refuse,
  renderTable,
  resolveCwd,
  safe,
  readStdin,
  safeLines,
  safeMessage,
  shownCommand,
  shownWord,
  skippedProjectJson,
  stillInLine,
  storeOpts,
  untrustedAliasLine,
  untrustedLine,
  warnSkippedProject,
} from './io.js';
import type { CommonOptions, IO } from './io.js';
/**
 * The CLI's terminal surface lives in io.ts; re-exported here because
 * commands.js is the import path the other command modules and the tests use.
 */
export { renderTable } from './io.js';
export type { IO } from './io.js';
/**
 * `doctor`, `install claude`, `harvest` and `export` live in their own
 * modules; commands.js keeps their handlers as lazy wrappers because this is
 * the import path index.ts, the MCP server, the daemon and the tests already
 * use. Static re-exports made every term command compile those graphs too --
 * the exporters alone were half a megabyte of the bundle's cold path. The
 * Claude-settings helpers they share are imported from claude-settings.js
 * directly; only the async handlers keep a commands.js name.
 */
import type {
  DoctorCheck,
  DoctorCliOptions,
  DoctorDeps,
  DoctorReport,
  DoctorReportOptions,
  LoginServiceProbe,
} from './cmd-doctor.js';
import type { InstallClaudeDeps, InstallClaudeOptions } from './cmd-install.js';
import type { ExportCliOptions } from './cmd-export.js';
import type { HarvestCliOptions, HarvestDeps } from './cmd-harvest.js';
export type { DoctorCliOptions, DoctorDeps, DoctorReport } from './cmd-doctor.js';
export type { InstallOutcome } from './cmd-install.js';
export type { ExportCliOptions, ExportFormatJson } from './cmd-export.js';
export type { HarvestCliOptions, HarvestDeps } from './cmd-harvest.js';

export function runDoctor(opts: DoctorCliOptions, io: IO, deps: DoctorDeps = {}): Promise<number> {
  return import('./cmd-doctor.js').then((m) => m.runDoctor(opts, io, deps));
}

export function runDoctorReport(opts: DoctorReportOptions, deps: DoctorDeps = {}): Promise<DoctorReport> {
  return import('./cmd-doctor.js').then((m) => m.runDoctorReport(opts, deps));
}

export function checkLoginService(probe: LoginServiceProbe): Promise<DoctorCheck> {
  return import('./cmd-doctor.js').then((m) => m.checkLoginService(probe));
}

export function runInstallClaude(opts: InstallClaudeOptions, io: IO, deps: InstallClaudeDeps = {}): Promise<number> {
  return import('./cmd-install.js').then((m) => m.runInstallClaude(opts, io, deps));
}

export function runHarvest(root: string | undefined, opts: HarvestCliOptions, io: IO, deps: HarvestDeps = {}): Promise<number> {
  return import('./cmd-harvest.js').then((m) => m.runHarvest(root, opts, io, deps));
}

export function runExport(requested: string | undefined, opts: ExportCliOptions, io: IO): Promise<number> {
  return import('./cmd-export.js').then((m) => m.runExport(requested, opts, io));
}
import { PromptClosedError, askCategory, createPrompter, isInteractive, splitList } from './prompt.js';
import type { Prompter } from './prompt.js';
import { errorMessage, isInputError, unexpectedErrorHint } from '../util/errors.js';
import { EXIT_FAILURE, EXIT_NOT_FOUND, EXIT_USAGE } from './exit-codes.js';

// ---------------------------------------------------------------------------
// IO + shared helpers
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------

export interface InitOptions extends CommonOptions {
  project?: boolean;
  /** Print `{ ok: true, scope, path, created, trust? }` (or `{ ok: false, error, nextStep? }`). */
  json?: boolean;
  /** Report what would be created; write nothing. */
  dryRun?: boolean;
}

const EXAMPLE_TERM_COMMENT = `
# Example term. To enable it, replace the empty \`terms: []\` above with:
#
# terms:
#   - canonical: Ashlr.AI
#     aliases: [Ashler, Ashlar, Ashler AI, Ashley our AI]
#     phonetic: ASH-ler
#     category: brand
#     notes: my company; never write Ashlar
#
# Or simply run:  lexicon add "Ashlr.AI" Ashler Ashlar --category brand
`;

export async function runInit(opts: InitOptions, io: IO): Promise<number> {
  const cwd = resolveCwd(opts);
  const paths = resolvePaths({ cwd });
  const scope: TermScope = opts.project ? 'project' : 'global';
  const target = opts.project
    ? (paths.project ?? defaultProjectPath(cwd))
    : paths.global;
  const dry = opts.dryRun === true;

  // Creating a project also promises to trust it. Check before creating
  // anything, including in a preview, so a broken registry cannot leave a
  // newly authored file untrusted while the preview claims success.
  if (scope === 'project' && !existsSync(target)) {
    const problem = await trustRegistryProblem({ cwd });
    if (problem !== undefined) throw new TrustRegistryUnreadableError(getTrustPath({ cwd }), problem);
  }

  // The existence check, the write and the appended example are one operation.
  // Apart, two inits race to create the same file and the second overwrites the
  // first, and an add landing between the write and the append is renamed away
  // by nothing but read back without the comment. The lock is re-entrant, so
  // the writeLexiconFile inside takes it again for free.
  // A failure throws to the CLI entry, which prints `{ ok: false, error, nextStep }` under --json.
  const created = dry ? !existsSync(target) : await createLexiconFile(target, scope);
  // The user asked for this file; that is the approval `lexicon trust` records.
  if (created && scope === 'project' && !dry) await trustProject(target, { cwd });
  // `trust` for a project file only: an existing one may be untrusted, which
  // is what decides whether its terms are merged. A dry run that reports a
  // file it would create also reports the `trusted` the create gives it.
  const trust =
    scope === 'project'
      ? created
        ? 'trusted'
        : await isTrusted({ path: target, scope, lexicon: emptyLexicon(), exists: true }, { cwd })
      : undefined;
  // An existing project file init did not create may be one the user never
  // reviewed (a cloned repo's) or edited since: its terms are not used until
  // it is trusted, which "already exists" alone did not say.
  const untrustedStep =
    !created && trust !== undefined && trust !== 'trusted'
      ? `${trust === 'changed' ? 'it has changed since it was trusted' : 'it is not trusted yet'}, so its terms are not used; review it and run: lexicon trust`
      : undefined;
  if (opts.json) {
    line(
      io,
      JSON.stringify(jsonOk({ ...dryRunPlan(dry), scope, path: target, created, ...(trust !== undefined ? { trust } : {}), ...(untrustedStep ? { nextStep: untrustedStep } : {}) })),
    );
    return 0;
  }
  if (!created) {
    line(io, `${scope} lexicon already exists: ${safe(target)}`);
    if (untrustedStep) line(io, dim(untrustedStep));
    return 0;
  }
  if (dry) {
    line(io, `would create ${scope} lexicon: ${safe(target)}${scope === 'project' ? ' (and trust it)' : ''}`);
    return 0;
  }
  line(io, `created ${scope} lexicon: ${safe(target)}`);
  if (scope === 'project') {
    line(io, dim(`trusted ${safe(target)} (it is re-pinned by lexicon add/harvest; after hand edits run: lexicon trust)`));
    line(io, dim('next: add a term with lexicon add "Ashlr.AI" Ashler --project'));
  } else {
    line(io, dim('next: add a term with lexicon add "Ashlr.AI" Ashler, or run lexicon setup for the guided first run'));
  }
  return 0;
}

/** Creates `target` with the default settings and the example comment; false when it already exists. */
export async function createLexiconFile(target: string, scope: TermScope): Promise<boolean> {
  return withLexiconLock(target, async () => {
    if (existsSync(target)) return false;
    const lexicon = emptyLexicon();
    lexicon.settings = { minConfidence: 0.82, phonetic: true, fuzzy: true, skipCode: true };
    const file: LexiconFile = { path: target, scope, lexicon, exists: false };
    await writeLexiconFile(file);
    // YAML comments survive round-trips as far as parsing goes (they are simply
    // ignored), so appending the example after the generated body is safe.
    await fs.appendFile(target, EXAMPLE_TERM_COMMENT, 'utf8');
    return true;
  });
}

// ---------------------------------------------------------------------------
// add / remove
// ---------------------------------------------------------------------------

export interface AddOptions extends CommonOptions {
  phonetic?: string;
  category?: string;
  notes?: string;
  project?: boolean;
  suggest?: boolean;
  never?: string[];
  /** Words that must also appear in the text for this term to apply. */
  context?: string[];
  /** `-i`: confirm suggested aliases as a checklist, then ask for phonetic and category. */
  interactive?: boolean;
  /** Print `{ term, path, created, scope, suggested }` as JSON instead of the summary lines. */
  json?: boolean;
  /** Report what would be written (created, merged, the file); write nothing. */
  dryRun?: boolean;
  /** Explicit global lexicon path (test hook, no CLI flag). */
  globalPath?: string;
}

/**
 * ctrl-D during `add -i` is a cancel: nothing has been written yet, so say so
 * and exit 0, as `review` and `harvest -i` stop. Any other error is rethrown.
 */
function addInputClosed(err: unknown, canonical: string, io: IO): number {
  if (!(err instanceof PromptClosedError)) throw err;
  line(io);
  line(io, `input closed before ${safe(canonical)} was saved; nothing was added`);
  return 0;
}

/** Why `runAdd` reports an alias as dropped (`droppedAliases[].reason` under --json). */
const SAME_AS_CANONICAL_REASON = 'differs from the canonical only in case, and matching already ignores case';

export async function runAdd(
  canonical: string,
  aliasArgs: readonly string[],
  opts: AddOptions,
  io: IO,
  prompter?: Prompter,
): Promise<number> {
  const trimmed = canonical.trim();
  if (!trimmed) throw emptyCanonical('add');
  const cwd = resolveCwd(opts);
  const scope: TermScope = opts.project ? 'project' : 'global';
  if (opts.interactive && !prompter && !isInteractive()) {
    throw new CliRefusal(
      'add --interactive needs a terminal (stdin and stdout must be a TTY); nothing was added',
      `pass the aliases as arguments instead: lexicon add ${shownWord(trimmed)} <alias...>`,
    );
  }
  if (opts.interactive && opts.json) {
    throw new CliRefusal(
      'add: --interactive and --json cannot be combined (the prompts would be mixed into the JSON); nothing was added',
      `drop one of them: lexicon add ${shownWord(trimmed)} --interactive on a terminal, or lexicon add ${shownWord(trimmed)} <alias...> --json in a script`,
    );
  }
  const ownPrompter = opts.interactive && !prompter;
  const p: Prompter | undefined = opts.interactive
    ? (prompter ?? createPrompter({ input: process.stdin, output: process.stdout }))
    : undefined;

  // A blank one is kept as given: addTerm refuses it, as MCP add_term and POST /add do.
  const aliases = aliasArgs.map((a) => (a.trim() ? a.trim() : a));
  let suggested: string[] = [];
  // No aliases and no --suggest: the suggestions apply only if this creates the
  // term (addTerm's defaultAliases), so `add X --never w` on an existing X adds none.
  const fallbackOnly = !opts.suggest && aliases.length === 0 && !p;
  if (opts.suggest || aliases.length === 0) {
    // A never word is excluded as given (`--suggest --never sass` on SaaS): the
    // store refuses an alias that is also a never word, since it never applies.
    const have = new Set([...aliases, ...(opts.never ?? []).map((w) => w.trim())].map((a) => a.toLowerCase()));
    suggested = suggestAliases(trimmed).filter((s) => {
      const key = s.toLowerCase();
      if (key === trimmed.toLowerCase() || have.has(key)) return false;
      have.add(key);
      return true;
    });
    if (p && aliasArgs.length === 0) {
      // Interactive: the suggestions are a checklist, not a fait accompli.
      try {
        const kept =
          suggested.length > 0
            ? await p.choose(
                `aliases for ${trimmed} (what STT is likely to write)`,
                suggested.map((s) => ({ label: s, value: s })),
                { multi: true },
              )
            : [];
        const extra = splitList(await p.ask('more aliases (comma-separated, Enter for none)')).filter((a) => {
          const key = a.toLowerCase();
          if (key === trimmed.toLowerCase() || kept.some((k) => k.toLowerCase() === key)) return false;
          return true;
        });
        suggested = kept;
        aliases.push(...kept, ...extra);
      } catch (err) {
        if (ownPrompter) p.close();
        return addInputClosed(err, trimmed, io);
      }
    } else if (!fallbackOnly) {
      aliases.push(...suggested);
    }
  }

  const term: Term = { canonical: trimmed, aliases };
  if (opts.phonetic) term.phonetic = opts.phonetic;
  let category = parseCategory(opts.category, 'lexicon add <canonical> <alias>');
  if (p) {
    try {
      const phonetic = (await p.ask('phonetic hint (e.g. ASH-ler, Enter for none)', { default: opts.phonetic ?? '' })).trim();
      if (phonetic) term.phonetic = phonetic;
      else delete term.phonetic;
      category = await askCategory(p, category ?? 'other', { onUnknown: (answer) => io.stderr(`lexicon: unknown category "${answer}" (expected one of: ${TERM_CATEGORIES.join(', ')})\n`) });
    } catch (err) {
      return addInputClosed(err, trimmed, io);
    } finally {
      if (ownPrompter) p.close();
    }
  }
  if (category) term.category = category;
  if (opts.notes) term.notes = opts.notes;
  // Passed as given: addTerm trims them and refuses a blank one, as MCP add_term and POST /add do.
  if (opts.never && opts.never.length > 0) term.never = [...opts.never];
  if (opts.context && opts.context.length > 0) term.context = [...opts.context];

  const result = await addTerm(term, {
    scope,
    ...storeOpts(opts, cwd, opts.dryRun === true),
    ...(fallbackOnly && suggested.length > 0 ? { defaultAliases: suggested } : {}),
  });
  // An alias another term already holds may keep being corrected to that
  // term; say so, as MCP add_term does, instead of plain success. Best
  // effort: a lexicon that will not load just loses the report.
  // The check reads the merged terms only, so a skipped (untrusted) project
  // file is never parsed for it (parseSkipped: false).
  const conflicts = await loadLexicon({ ...storeOpts(opts, cwd, opts.dryRun === true), parseSkipped: false }).then(
    (loaded) => spellingConflicts(loaded.merged, result.term.aliases, result.term.canonical),
    () => [],
  );
  // An alias that is the canonical in another case (`add Yod yod`) is
  // dropped by addTerm, since matching ignores case: say so instead of
  // printing `aliases: (none)` as if it had been taken.
  const canonicalKey = spellingKey(result.term.canonical);
  const sameAsCanonical = [...new Set(aliases.filter((a) => a.trim() !== '' && spellingKey(a) === canonicalKey))];
  const droppedAliases = sameAsCanonical.map((alias) => ({ alias, reason: SAME_AS_CANONICAL_REASON }));
  if (opts.json) {
    line(
      io,
      JSON.stringify(
        jsonOk({
          ...dryRunPlan(opts.dryRun),
          term: result.term,
          path: result.file.path,
          created: result.created,
          ...(result.unchanged ? { unchanged: true } : {}),
          scope,
          // The suggestions this call applied: the fallback ones only when it
          // created the term, as the text output marks them. They used to be
          // listed for an existing term too, where none was added.
          suggested: !fallbackOnly || result.created ? suggested : [],
          ...(conflicts.length > 0 ? { conflicts, note: conflictNote(conflicts) } : result.unchanged ? { note: unchangedTermNote(result.term.canonical) } : {}),
          ...(droppedAliases.length > 0 ? { droppedAliases } : {}),
        }),
      ),
    );
    return 0;
  }
  if (result.unchanged) {
    // The term already had every alias and field given: "merged" read as a change.
    line(io, `${unchangedTermNote(safe(result.term.canonical))} (${scope}: ${safeMessage(result.file.path)})`);
  } else if (opts.dryRun) {
    line(io, `would ${result.created ? 'create' : 'merge'} ${bold(safe(result.term.canonical))} (${scope}) in ${safeMessage(result.file.path)}; nothing was written`);
  } else {
    line(io, `${result.created ? green('created') : green('merged')} ${bold(safe(result.term.canonical))} (${scope}) in ${safeMessage(result.file.path)}`);
  }
  // One aliases line: the suggestions are marked in it rather than listed
  // again on a line of their own (`suggested aliases: Fo` then `aliases: Fo`).
  const saved = result.term.aliases;
  const marked =
    suggested.length > 0 && !p && (!fallbackOnly || result.created)
      ? suggested.filter((s) => saved.some((a) => a.toLowerCase() === s.toLowerCase()))
      : [];
  const suggestedNote =
    marked.length === 0 ? '' : marked.length === saved.length ? ' (suggested)' : ` (suggested: ${safe(marked.join(', '))})`;
  line(io, `aliases: ${saved.length > 0 ? safe(saved.join(', ')) + dim(suggestedNote) : dim('(none)')}`);
  for (const alias of sameAsCanonical) line(io, `note: ${safe(alias)} was not added as an alias of ${safe(result.term.canonical)}: it ${SAME_AS_CANONICAL_REASON}`);
  for (const c of conflicts) line(io, conflictLine(c));
  if (scope === 'project' && !opts.dryRun) line(io, dim(`project lexicon trusted at its new content (${safeMessage(result.file.path)})`));
  if (scope === 'project' && opts.dryRun) line(io, dim(`a real run also re-pins the project lexicon's trust (${safeMessage(result.file.path)})`));
  return 0;
}

export interface RemoveOptions extends CommonOptions {
  project?: boolean;
  /** Only the global lexicon (the mirror of `project`). */
  global?: boolean;
  /** Print `{ canonical, removed }` as JSON (a miss still prints it, with code 2 for not found). */
  json?: boolean;
  /** Remove only this alias from the term, keeping the term. */
  alias?: string;
  /** Report what would be removed; write nothing. */
  dryRun?: boolean;
}

export async function runRemove(canonical: string, opts: RemoveOptions, io: IO): Promise<number> {
  const cwd = resolveCwd(opts);
  if (opts.project && opts.global) {
    return refuse(io, opts.json, '--project and --global cannot be combined', 'pass one of --project or --global, or omit both to try the project lexicon, then the global one');
  }
  // An empty canonical used to reach the store and come back as `term "" not
  // found` with the lexicon-empty step, when the real problem was the argument.
  if (canonical.trim() === '') {
    return refuse(io, opts.json, 'canonical must not be empty; nothing was removed', 'pass the term to remove, e.g. lexicon remove "Ashlr.AI"');
  }
  const scope: TermScope | undefined = opts.project ? 'project' : opts.global ? 'global' : undefined;
  if (opts.alias !== undefined) return runRemoveAlias(canonical, opts.alias, opts, scope, cwd, io);
  // Which files hold the term before the edit: removeTerm edits only the
  // first (project, then global), and a copy left in the other file keeps
  // correcting. A skipped (untrusted) project file is never edited, but a copy
  // there wins the merge once the user trusts it, so it is named too (path
  // only). Best effort: a file that will not load just loses the report.
  const loaded = await loadLexicon({ cwd, ...(opts.dryRun ? { dryRun: true } : {}) }).catch(() => undefined);
  const holders = loaded ? termHolders(loaded, canonical) : [];
  const untrusted = loaded ? untrustedTermHolder(loaded, canonical) : undefined;
  const dry = opts.dryRun === true;
  let removed: boolean;
  try {
    removed = await removeTerm(canonical, { ...(scope ? { scope } : {}), cwd, ...(dry ? { dryRun: true } : {}) });
  } catch (err) {
    if (!isProjectTrustError(err)) throw err;
    // Without a scope the untrusted project copy comes first and is refused;
    // the global copy is still removable on its own.
    const global = holders.find((h) => h.scope === 'global');
    if (opts.json) {
      const nextStep = global ? `run ${commandLine(['lexicon', 'remove', canonical, '--global'])} to remove only the global copy, or ${PROJECT_TRUST_NEXT_STEP}` : PROJECT_TRUST_NEXT_STEP;
      line(io, JSON.stringify({ ...jsonError(errorMessage(err), nextStep), canonical, removed: false, ...(dry ? { dryRun: true } : {}), ...(untrusted ? { untrustedProject: untrusted } : {}) }));
    }
    io.stderr(`lexicon: ${safeMessage(errorMessage(err))}\n`);
    if (global) io.stderr(`lexicon: to remove only the global copy (${safeMessage(global.path)}): ${shownCommand(['lexicon', 'remove', canonical, '--global'])}\n`);
    else io.stderr(`lexicon: ${PROJECT_TRUST_NEXT_STEP}\n`);
    return EXIT_FAILURE;
  }
  const from = removed ? (scope ? holders.find((h) => h.scope === scope) : holders[0]) : undefined;
  // The spelling the file held, not the one typed: `lexicon remove yod` removes "Yod".
  const fromFile = from && loaded ? (from.scope === 'project' ? loaded.project : loaded.global) : undefined;
  const removedName = fromFile?.lexicon.terms.find((t) => spellingKey(t.canonical) === spellingKey(canonical))?.canonical ?? canonical;
  const stillIn = removed ? holders.filter((h) => h !== from) : [];
  const other = scope ? holders.find((h) => h.scope !== scope) : undefined;
  // What to do about a miss, also the `nextStep` under --json: the flag for
  // the file that does hold it, else how to find the exact spelling.
  const missStep = other
    ? `it is in the ${other.scope} lexicon (${other.path}); run with --${other.scope} to remove it`
    : untrusted
      ? undefined
      : (emptyLexiconRemoveStep(loaded) ?? 'run lexicon list to see the exact canonical spellings');
  const notFound = (): string =>
    `lexicon: term "${safe(canonical)}" not found${scope ? ` in ${scope} lexicon` : ''}\n` +
    (missStep ? `lexicon: ${safeMessage(missStep)}\n` : '') +
    (untrusted
      ? `lexicon: it is in the ${untrusted.trust === 'changed' ? 'changed' : 'untrusted'} project lexicon (${safeMessage(untrusted.path)}), which is not loaded or edited; review it and run lexicon trust before removing it there\n`
      : '');
  const extra = { ...(dry ? { dryRun: true } : {}), ...(stillIn.length > 0 ? { stillIn } : {}), ...(untrusted ? { untrustedProject: untrusted } : {}) };
  if (opts.json) {
    // A miss is a failure document like every other --json refusal: `ok: false` and `error` lead it;
    // a removal leads with `ok: true`.
    const failure = removed ? {} : jsonError(`term "${canonical}" not found${scope ? ` in ${scope} lexicon` : ''}`, missStep);
    line(io, JSON.stringify(removed ? jsonOk({ ...dryRunPlan(dry), canonical: removedName, removed, ...extra }) : { ...failure, canonical, removed, ...extra }));
    if (!removed) io.stderr(notFound());
    return removed ? 0 : EXIT_NOT_FOUND;
  }
  if (!removed) {
    io.stderr(notFound());
    return EXIT_NOT_FOUND;
  }
  line(io, `${dry ? 'would remove' : 'removed'} ${bold(safe(removedName))}${from ? ` from ${safeMessage(from.path)}` : ''}`);
  for (const h of stillIn) line(io, stillInLine(removedName, h));
  if (untrusted) line(io, untrustedLine(removedName, untrusted));
  return 0;
}

/**
 * `remove <canonical> --alias <alias>`: drop one alias and keep the term. An
 * unknown term or alias exits 2, not found (with `{ removed: false, error }`
 * under --json). When the skipped (untrusted) project file's copy of the term holds
 * the alias too, that copy is named (path only, `untrustedAliasHolder`) and
 * never edited: a `warn:` line, and `untrustedProject` under --json. A
 * refused untrusted project file (it comes first without a scope) prints the
 * trust error, a `--global` hint when the global copy holds the alias, and
 * exits 1, as `remove` does for a term.
 */
/**
 * The next step for a `remove` (with or without `--alias`) that missed on a
 * lexicon with no terms, or undefined when it has some (or did not load).
 * `lexicon list` shows nothing there, so pointing to it was a dead end: say
 * there is nothing to remove and how to get terms, or `lexicon trust` when
 * the only terms are in an untrusted project file that was not loaded.
 */
function emptyLexiconRemoveStep(loaded: LoadedLexicon | undefined): string | undefined {
  if (loaded === undefined || loaded.merged.terms.length > 0) return undefined;
  return loaded.skippedProject
    ? `${onlyUntrustedTerms('is not loaded')}; review it and run lexicon trust`
    : `${noTermsYet({ lower: true, so: 'there is nothing to remove' })}; run lexicon setup, or add one with: lexicon add <canonical> <alias>`;
}

/**
 * The next step after `remove <canonical> --alias <alias>` missed on a
 * lexicon that has terms: the aliases the term does have (with the command
 * that removes one), or, when no loaded file in reach holds the term, how to
 * find its exact spelling. It used to be the generic "fix what error names".
 */
function aliasMissStep(loaded: LoadedLexicon | undefined, scope: TermScope | undefined, canonical: string): string | undefined {
  if (loaded === undefined) return undefined;
  const key = spellingKey(canonical);
  const files = scope === 'project' ? [loaded.project] : scope === 'global' ? [loaded.global] : [loaded.project, loaded.global];
  const term = files.flatMap((f) => f?.lexicon.terms ?? []).find((t) => spellingKey(t.canonical) === key);
  if (!term) return `run ${commandLine(['lexicon', 'list', '--query', canonical.trim()])} to see the exact spellings of the terms`;
  if (term.aliases.length === 0) {
    return `"${term.canonical}" has no aliases; to remove the term itself, run ${commandLine(['lexicon', 'remove', term.canonical, ...(scope ? [`--${scope}`] : [])])}`;
  }
  return `the aliases of "${term.canonical}" are: ${term.aliases.join(', ')}; remove one with ${commandLine(['lexicon', 'remove', term.canonical])} --alias <alias>${scope ? ` --${scope}` : ''}`;
}

async function runRemoveAlias(
  canonical: string,
  alias: string,
  opts: RemoveOptions,
  scope: TermScope | undefined,
  cwd: string,
  io: IO,
): Promise<number> {
  // An empty alias got the store's `alias must not be empty` with a next step
  // naming the term's other aliases or an empty lexicon: the flag value was
  // the problem, not the lexicon.
  if (alias.trim() === '') {
    return refuse(io, opts.json, 'alias must not be empty; nothing was removed', `pass the alias to drop, e.g. ${shownCommand(['lexicon', 'remove', canonical, '--alias', 'Ashler'])}`);
  }
  // Best effort: a lexicon that will not load just loses the report.
  const loaded = await loadLexicon({ cwd, ...(opts.dryRun ? { dryRun: true } : {}) }).catch(() => undefined);
  const untrusted = loaded ? untrustedAliasHolder(loaded, canonical, alias) : undefined;
  const dry = opts.dryRun === true;
  const extra = { ...(dry ? { dryRun: true } : {}), ...(untrusted ? { untrustedProject: untrusted } : {}) };
  let result: RemoveAliasResult;
  try {
    result = await removeAlias(canonical, alias, { ...(scope ? { scope } : {}), cwd, ...(dry ? { dryRun: true } : {}) });
  } catch (err) {
    // Every failure exits 1 (exit-codes.ts); the names say why.
    const code = isProjectTrustError(err) ? EXIT_FAILURE : isInputError(err) ? EXIT_NOT_FOUND : EXIT_USAGE;
    const message = errorMessage(err);
    // Compared as the store compares spellings (spellingKey: trimmed,
    // lowercased, NFC): `Cafe` plus U+0301 typed for a stored `Café` missed
    // here though removeAlias would find it, so the --global hint was lost.
    const holdsAlias = (file: LexiconFile | undefined): boolean =>
      file?.lexicon.terms.some(
        (t) => spellingKey(t.canonical) === spellingKey(canonical) && t.aliases.some((a) => spellingKey(a) === spellingKey(alias)),
      ) === true;
    // --project or --global named a file whose copy lacks the term or the
    // alias while the other (loaded) file's copy has it: name that file and
    // the flag, as `remove` without --alias does.
    const other = scope === 'project' ? loaded?.global : scope === 'global' ? loaded?.project : undefined;
    const globalHasAlias = isProjectTrustError(err) && holdsAlias(loaded?.global);
    const elsewhere = isProjectTrustError(err)
      ? undefined
      : isInputError(err) && other && holdsAlias(other)
        ? `it is an alias of "${canonical}" in the ${other.scope} lexicon (${other.path}); run with --${other.scope} to remove it there, or with neither flag to remove it from every file whose copy has it`
        : isInputError(err) && !untrusted
          ? (emptyLexiconRemoveStep(loaded) ?? aliasMissStep(loaded, scope, canonical))
          : !isInputError(err)
            ? (errorNextStep(err) ?? unexpectedErrorHint(err))
            : undefined;
    const jsonNextStep = isProjectTrustError(err)
      ? globalHasAlias
        ? `run ${commandLine(['lexicon', 'remove', canonical, '--alias', alias, '--global'])} to remove it only from the global copy, or ${PROJECT_TRUST_NEXT_STEP}`
        : PROJECT_TRUST_NEXT_STEP
      : elsewhere;
    if (opts.json) line(io, JSON.stringify({ ...jsonError(message, jsonNextStep), canonical, alias, removed: false, ...extra }));
    io.stderr(`lexicon: ${safeMessage(message)}\n`);
    if (elsewhere) io.stderr(`lexicon: ${safeMessage(elsewhere)}\n`);
    if (isProjectTrustError(err)) {
      if (globalHasAlias) {
        io.stderr(`lexicon: to remove it only from the global copy (${safeMessage(loaded!.global.path)}): ${shownCommand(['lexicon', 'remove', canonical, '--alias', alias, '--global'])}\n`);
      } else {
        io.stderr(`lexicon: ${PROJECT_TRUST_NEXT_STEP}\n`);
      }
    } else if (untrusted) {
      io.stderr(`lexicon: ${untrustedAliasLine(canonical, alias, untrusted).replace(/^warn: /, '')}\n`);
    }
    if (!isInputError(err)) debugStack(io, err);
    return code;
  }
  const paths = result.files.map((f) => f.path);
  if (opts.json) {
    line(io, JSON.stringify(jsonOk({ ...dryRunPlan(dry), canonical: result.term.canonical, alias, removed: true, aliases: result.term.aliases, paths, ...extra })));
    return 0;
  }
  line(io, `${dry ? 'would remove' : 'removed'} alias ${bold(safe(alias))} from ${bold(safe(result.term.canonical))} in ${safeMessage(paths.join(', '))}`);
  line(io, `aliases: ${result.term.aliases.length > 0 ? safe(result.term.aliases.join(', ')) : dim('(none)')}`);
  if (untrusted) line(io, untrustedAliasLine(result.term.canonical, alias, untrusted));
  return 0;
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

export interface ListOptions extends CommonOptions {
  json?: boolean;
  /**
   * Print the object MCP `list_terms` returns (`{ terms, counts, paths,
   * projectTrust?, skippedProject?, note? }`) instead of the bare array
   * `--json` prints. Implies `json`.
   */
  full?: boolean;
  category?: string;
  query?: string;
  /** Matching terms to skip first, as MCP list_terms `offset` (0 when omitted). */
  offset?: number | string;
  /** Most terms to print, as MCP list_terms `limit` (every one when omitted). */
  limit?: number | string;
}

export async function runList(opts: ListOptions, io: IO): Promise<number> {
  const cwd = resolveCwd(opts);
  // A skipped project file is named by path only, so it is never parsed.
  // Checked before the lexicon is read, as the other integer options are.
  const offset = parseOffsetOption(opts.offset, '--offset');
  const limit = parseIntOption(opts.limit, '--limit');
  const loaded = await loadLexicon({ cwd, parseSkipped: false });
  warnSkippedProject(loaded, io);
  let terms = loaded.merged.terms;
  const category = parseCategory(opts.category, 'lexicon list');
  // A term without a category is an `other` one, as for export --category.
  if (category) terms = terms.filter((t) => (t.category ?? 'other') === category);
  // Trimmed, as MCP list_terms trims it: a pasted " Ashler" matched nothing
  // here while the agent's list_terms found the term, and a query of only
  // spaces filters nothing in either.
  const query = opts.query?.trim();
  if (query) {
    const q = query.toLowerCase();
    terms = terms.filter(
      (t) => t.canonical.toLowerCase().includes(q) || t.aliases.some((a) => a.toLowerCase().includes(q)),
    );
  }

  const filters = [
    ...(opts.category !== undefined ? [`--category ${opts.category}`] : []),
    ...(query ? [`--query ${JSON.stringify(query)}`] : []),
  ];
  const total = loaded.merged.terms.length;
  const matched = terms.length;
  // The whole list unless a page was asked for, as MCP list_terms pages it.
  const { items: pageItems, page } = pageTermList(terms, {
    ...(offset !== undefined ? { offset } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  terms = pageItems;
  // Why the list is empty, as MCP list_terms says it in `note`: "no terms
  // match" for a lexicon that had none at all sent a first user to fix the
  // filter, and a filter that missed named no way to see what is there.
  const emptyNote =
    terms.length > 0 || loaded.skippedProject
      ? undefined
      : matched > 0
        ? offsetPastEndNote(page?.offset ?? 0, matched)
        : total === 0
          ? emptyLexiconNote()
          : noTermMatchesNote({ filter: filters.join(' '), filters: filters.length, total });

  if (opts.full) {
    // The MCP list_terms shape; plain --json keeps the bare array scripts already parse.
    const skipped = skippedProjectJson(loaded);
    const payload = {
      terms,
      counts: {
        matched,
        total: loaded.merged.terms.length,
        global: loaded.global.lexicon.terms.length,
        project: loaded.project?.lexicon.terms.length ?? 0,
      },
      paths: { global: loaded.global.path, ...(loaded.project ? { project: loaded.project.path } : {}) },
      ...(page ? { page } : {}),
      ...skipped,
      ...(emptyNote ? { note: emptyNote } : {}),
    };
    line(io, JSON.stringify(jsonOk(payload)));
    return 0;
  }
  if (opts.json) {
    line(io, JSON.stringify(terms));
    return 0;
  }

  if (terms.length === 0 && matched > 0) {
    line(io, dim(offsetPastEndNote(page?.offset ?? 0, matched)));
  } else if (terms.length === 0) {
    // With every term in a project file that was skipped, adding a global
    // term is not what is missing: trusting the file is.
    const empty = loaded.skippedProject
      ? ' applied: the project lexicon is not trusted, so its terms are not loaded. Review it and run: lexicon trust'
      : ' yet. Try: lexicon add "Ashlr.AI" Ashler';
    line(
      io,
      dim(
        total > 0 && filters.length > 0
          ? noTermMatchesNote({ filter: safe(filters.join(' ')), filters: filters.length, total })
          : 'no terms' + empty,
      ),
    );
  } else {
    const rows = terms.map((t) => [
      t.canonical,
      t.aliases.join(', '),
      t.category ?? '',
      String(t.hits ?? 0),
    ]);
    io.stdout(renderTable(rows, ['canonical', 'aliases', 'category', 'hits']));
    if (page) {
      const first = page.offset + 1;
      const more = page.nextOffset !== undefined ? `; the next page is --offset ${page.nextOffset}` : '';
      line(io, dim(`terms ${first} to ${page.offset + page.returned} of ${matched}${more}`));
    }
  }
  line(io);
  line(io, `global: ${safe(loaded.global.path)}`);
  const projectLabel = loaded.project
    ? safe(loaded.project.path)
    : loaded.skippedProject
      ? `${safe(loaded.skippedProject.path)} (${loaded.projectTrust === 'changed' ? 'changed since trusted' : 'untrusted'}, not loaded)`
      : '(none)';
  line(io, `project: ${projectLabel}`);
  return 0;
}

// ---------------------------------------------------------------------------
// normalize
// ---------------------------------------------------------------------------

export interface NormalizeCliOptions extends CommonOptions {
  json?: boolean;
  diff?: boolean;
  dryRun?: boolean;
  minConfidence?: string | number;
  /** commander `--no-phonetic`: true unless the flag was given. Only `false` is forwarded. */
  phonetic?: boolean;
  /** commander `--no-fuzzy`: same convention as phonetic. */
  fuzzy?: boolean;
  /** Merge the project lexicon even when it is not trusted. */
  includeUntrusted?: boolean;
}

export function buildNormalizeOptions(opts: NormalizeCliOptions): NormalizeOptions {
  const out: NormalizeOptions = {};
  if (opts.minConfidence !== undefined) {
    // A blank value is refused: Number('') is 0, so `--min-confidence ""`
    // (an unset shell variable) accepted every fuzzy and phonetic match.
    const n = typeof opts.minConfidence === 'number' ? opts.minConfidence : opts.minConfidence.trim() === '' ? Number.NaN : Number(opts.minConfidence);
    if (!Number.isFinite(n) || n < 0 || n > 1) {
      throw new Error('--min-confidence must be a number between 0 and 1');
    }
    out.minConfidence = n;
  }
  // Only forward explicit disables so the lexicon's own settings stay in charge otherwise.
  if (opts.phonetic === false) out.phonetic = false;
  if (opts.fuzzy === false) out.fuzzy = false;
  if (opts.dryRun) out.dryRun = true;
  return out;
}

/**
 * `lexicon normalize`: a filter. Always exits 0; if the lexicon cannot be loaded
 * the input is passed through unchanged and the problem is reported on stderr.
 */
export async function runNormalize(
  args: readonly string[],
  opts: NormalizeCliOptions,
  io: IO,
  readInput: () => Promise<string> = readStdin,
): Promise<number> {
  // A bad flag value is a usage error, refused before stdin is read: under
  // --json it is `{ ok: false, error, nextStep }` like every other refusal,
  // where the thrown error left a document with no next step.
  let normalizeOpts: NormalizeOptions;
  try {
    normalizeOpts = buildNormalizeOptions(opts);
  } catch (err) {
    return refuse(io, opts.json, errorMessage(err), 'pass a value from 0 to 1, e.g. --min-confidence 0.8 (see: lexicon normalize --help)');
  }
  const fromArgs = args.length > 0;
  const text = fromArgs ? args.join(' ') : await readInput();
  const emit = (s: string): void => {
    io.stdout(fromArgs ? `${s}\n` : s);
  };

  if (text.length === 0) {
    // Still exit 0 with stdout round-tripping the (empty) input, but say why
    // nothing happened: `lexicon normalize < empty.txt` (or a forgotten pipe)
    // exited 0 without a word. stderr only, so the protocol is unchanged.
    io.stderr(
      `lexicon: no text to correct (${fromArgs ? 'the argument was empty' : 'stdin was empty'}); ` +
        'pass it as arguments: lexicon normalize "ping ashler", or pipe it in: echo "ping ashler" | lexicon normalize\n',
    );
    // Pretty-printed like every other normalize --json document.
    if (opts.json) line(io, JSON.stringify(jsonOk({ input: '', output: '', replacements: [], changed: false })));
    return 0;
  }

  try {
    const cwd = resolveCwd(opts);
    // The index cache read starts with the lexicon load rather than after it
    // (see loadMatcherIndex's cacheText); --include-untrusted builds the index
    // in memory, so nothing is read for it.
    const indexCacheText =
      opts.includeUntrusted === true
        ? undefined
        : fs.readFile(path.join(path.dirname(resolvePaths({ cwd }).global), INDEX_CACHE_FILE_NAME), 'utf8').catch(() => undefined);
    // A skipped project file is named by path only, so it is never parsed;
    // --include-untrusted merges it, and parseSkipped is ignored then.
    const loaded = await loadLexicon({ cwd, includeUntrusted: opts.includeUntrusted === true, parseSkipped: false });
    warnSkippedProject(loaded, io);
    // `npx @ashlr/lexicon normalize "ping ashler"` with nothing set up is the
    // cheapest demo of the product, and with an empty lexicon it would print
    // the input back unchanged -- a demo of nothing. Stand in the example
    // terms and say so on stderr, so stdout still round-trips exactly.
    //
    // Arguments only, never stdin: a human typing a sentence is trying the
    // tool, whereas `cat notes.md | lexicon normalize` is a pipeline whose
    // bytes must not be rewritten by terms the user never chose.
    const useExample = fromArgs && isEmptyLexicon(loaded.merged);
    if (useExample) {
      // A skipped project file holds terms; they are just not trusted yet, so
      // the way to them is `lexicon trust`, not building a lexicon from scratch.
      // The term list is read off DEMO_LEXICON itself, so the notice cannot
      // drift from the example it announces.
      const terms = DEMO_LEXICON.terms.map((t) => t.canonical).join(', ');
      io.stderr(
        loaded.skippedProject
          ? `lexicon: no trusted terms yet, so this is the built-in example (${terms}).\n` +
              'lexicon: the project lexicon is not trusted, so its terms were not used; review it and run `lexicon trust` to use them. Nothing was written.\n'
          : `lexicon: no terms yet, so this is the built-in example (${terms}).\n` +
              'lexicon: run `lexicon setup` to build your own; nothing was written.\n',
      );
    }
    // The matcher index of a large lexicon comes from index-cache.json, the
    // entry the prompt hook, `lexicon serve` and the MCP tool already share
    // (see loadMatcherIndex), instead of a rebuild on every call: 40 ms down
    // to 15 for 2000 terms. The built-in example and an --include-untrusted
    // merge are one-off lexicons no other surface matches against, so they
    // are built in memory and never cached; --dry-run writes nothing at all.
    const index =
      useExample || opts.includeUntrusted === true
        ? buildIndex(useExample ? DEMO_LEXICON : loaded.merged)
        : await loadMatcherIndex(loaded, { write: opts.dryRun !== true, cacheText: indexCacheText });
    const result = normalizeWithIndex(text, index, normalizeOpts);
    // The summary goes to stderr whatever stdout carries, so `--json --diff`
    // keeps both. `--dry-run` alone shows it too: it promises to report the
    // replacements, and stdout (the unchanged input) reports nothing. Before,
    // `--json` dropped `--diff` and a plain `--dry-run` printed no report at all.
    if (opts.diff || (opts.dryRun && !opts.json)) {
      const summary = diffSummary(result);
      // stdout must round-trip the user's text byte-exactly; the stderr diff quotes lexicon content, so it is sanitized per line.
      if (summary) io.stderr(ensureNewline(safeLines(summary)));
    }
    if (opts.json) {
      // Additive keys, as MCP normalize_transcript carries the skipped-project
      // ones: otherwise a script reading only stdout cannot tell corrections
      // from the built-in example, or an unchanged result from a skipped file.
      // `ok: true` first, as on every other --json success; the rest is the NormalizeResult.
      line(io, JSON.stringify(jsonOk({ ...result, ...(useExample ? { example: true } : {}), ...skippedProjectJson(loaded) })));
      return 0;
    }
    emit(result.output);
  } catch (err) {
    // Two contracts pull in opposite directions here, so each gets its own
    // channel. stdout still round-trips the text byte-exactly, because
    // `... | lexicon normalize | ...` must never drop or mangle a pipeline's
    // bytes just because the lexicon is broken. The exit code becomes 1,
    // because "no corrections applied" and "nothing needed correcting" are
    // different answers and exit 0 made them indistinguishable: a script, a
    // watcher or a person saw silence and concluded it was working.
    const message = errorMessage(err);
    const hint = errorNextStep(err);
    io.stderr(`lexicon: ${safeMessage(message)}\n`);
    if (hint) io.stderr(`lexicon: ${safeMessage(hint)}\n`);
    io.stderr(`lexicon: no corrections were applied and the text is unchanged${hint ? '' : ' (run: lexicon doctor)'}\n`);
    debugStack(io, err);
    if (opts.json) {
      // `{ ok: false, error, nextStep }` and then the unchanged NormalizeResult,
      // so a script reading `output` still gets the input back.
      const nextStep = hint ?? 'no corrections were applied and the text is unchanged; run: lexicon doctor';
      line(io, JSON.stringify({ ...jsonError(message, nextStep), input: text, output: text, replacements: [], changed: false }));
    } else {
      emit(text);
    }
    return 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// path
// ---------------------------------------------------------------------------

export interface PathOptions extends CommonOptions {
  /** Print `{ global, project }` as JSON (`project` is null when there is no project lexicon). */
  json?: boolean;
}

export async function runPath(opts: PathOptions, io: IO): Promise<number> {
  const paths = resolvePaths({ cwd: resolveCwd(opts) });
  if (opts.json) {
    line(io, JSON.stringify(jsonOk({ global: paths.global, project: paths.project ?? null })));
    return 0;
  }
  line(io, `global: ${safe(paths.global)}`);
  line(io, `project: ${paths.project ? safe(paths.project) : '(none)'}`);
  return 0;
}
