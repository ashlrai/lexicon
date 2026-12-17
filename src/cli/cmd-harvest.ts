/**
 * `lexicon harvest`: scan a repository's docs and source for names a lexicon
 * should know, print the candidates, and optionally add them to the project
 * lexicon (`--add`, `--interactive`). Loaded lazily by commands.js's
 * runHarvest wrapper, so the harvest scan and the interactive walkthrough it
 * shares with `review` stay out of the common commands' import graph.
 */
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  HARVEST_MAX_LIMIT,
  ProjectTrustError,
  addTerms,
  emptyLexicon,
  harvestReport,
  harvestTruncatedNote,
  isProjectTrustError,
  isTrusted,
  resolvePaths,
} from '../core/index.js';
import type { HarvestCandidate, HarvestOptions, Term } from '../core/index.js';
import {
  CliRefusal,
  debugStack,
  dim,
  errorNextStep,
  green,
  jsonError,
  jsonOk,
  line,
  parseIntOption,
  plural,
  refuse,
  renderTable,
  resolveCwd,
  safe,
  safeMessage,
  shownCommand,
  storeOpts,
} from './io.js';
import type { CommonOptions, IO } from './io.js';
import { createPrompter, isInteractive } from './prompt.js';
import type { Prompter } from './prompt.js';
import { errorMessage } from '../util/errors.js';
import { EXIT_FAILURE, EXIT_NOT_FOUND } from './exit-codes.js';

export interface HarvestCliOptions extends CommonOptions {
  limit?: string | number;
  minCount?: string | number;
  add?: boolean;
  json?: boolean;
  /**
   * Print one object instead of the bare candidate array `--json` prints: the
   * keys MCP `harvest_repo` returns (`root`, `candidates`, `count`, and with
   * `--add` the number `added`) plus `created`, `merged` and `path` for an add.
   * Implies `json`. Printed after the add, so it reports what was written.
   */
  full?: boolean;
  /** `-i`: walk candidates one by one. Implied by `--add` on a terminal unless `--yes`. */
  interactive?: boolean;
  /** With `--add`: add every candidate without prompting even on a terminal. */
  yes?: boolean;
  /** Also propose names seen only as a PascalCase symbol in source. */
  symbols?: boolean;
  /** With --add: report what would be added to the project lexicon; write nothing. */
  dryRun?: boolean;
  /** Explicit global lexicon path (test hook, no CLI flag). */
  globalPath?: string;
}

/** Test hooks for runHarvest: TTY detection and the prompter used for the walkthrough. */
export interface HarvestDeps {
  isInteractive?: () => boolean;
  createPrompter?: () => Prompter;
}

export async function runHarvest(
  root: string | undefined,
  opts: HarvestCliOptions,
  io: IO,
  deps: HarvestDeps = {},
): Promise<number> {
  const cwd = resolveCwd(opts);
  const target = path.resolve(cwd, root ?? '.');
  // --full is --json with one object on stdout instead of the bare array.
  const json = opts.json === true || opts.full === true;
  if (!existsSync(target)) {
    const fallback = shownCommand(['lexicon', 'harvest', opts.cwd ? cwd : '.']);
    return refuse(io, json, `harvest: path does not exist: ${target}`, `check the path, or scan the working directory with: ${fallback}`, EXIT_NOT_FOUND);
  }
  if (!statSync(target).isDirectory()) {
    return refuse(io, json, `harvest: not a directory: ${target}`, `scan the containing directory with: ${shownCommand(['lexicon', 'harvest', path.dirname(target)])}`);
  }

  const tty = (deps.isInteractive ?? isInteractive)();
  if (opts.interactive && !tty) {
    throw new CliRefusal(
      'harvest --interactive needs a terminal (stdin and stdout must be a TTY); nothing was added',
      'run lexicon harvest to list the candidates, or lexicon harvest --add --yes to add every one without prompts',
    );
  }
  if (opts.interactive && json) {
    throw new CliRefusal(
      'harvest: --interactive and --json cannot be combined (the prompts would be mixed into the JSON); nothing was added',
      'drop one of them: lexicon harvest --interactive on a terminal, or lexicon harvest --json (add --add --yes to write) in a script',
    );
  }
  const interactive = opts.interactive === true || (opts.add === true && !opts.yes && !json && tty);

  // The flags first: a bad --limit or --min-count is the error to report,
  // not the project-trust refusal below, which fixing the flag cannot clear.
  const harvestOpts: HarvestOptions = {};
  const limit = parseIntOption(opts.limit, '--limit', HARVEST_MAX_LIMIT);
  const minCount = parseIntOption(opts.minCount, '--min-count');
  if (limit !== undefined) harvestOpts.limit = limit;
  if (minCount !== undefined) harvestOpts.minCount = minCount;
  if (opts.symbols) harvestOpts.symbols = true;

  // `--add` writes to the project file, which refuses an untrusted one. Check
  // up front, as the interactive walk does: the table (or the --json array)
  // used to print first, so the output read as a success right before exit 1.
  const store = storeOpts(opts, target);
  if (opts.add && !interactive) {
    const projectPath = resolvePaths(store).project;
    if (projectPath && existsSync(projectPath)) {
      const status = await isTrusted({ path: projectPath, scope: 'project', lexicon: emptyLexicon(), exists: true }, store);
      if (status !== 'trusted') {
        const message = new ProjectTrustError(projectPath, status).message;
        const nextStep = `review ${projectPath} and run lexicon trust, then run lexicon harvest --add again`;
        if (json) line(io, JSON.stringify({ ...jsonError(message, nextStep), added: false, path: projectPath, projectTrust: status }));
        io.stderr(`lexicon: ${safeMessage(message)}\n`);
        io.stderr(`lexicon: ${safeMessage(nextStep)}\n`);
        return EXIT_FAILURE;
      }
    }
  }

  const report = await harvestReport(target, harvestOpts);
  const candidates: HarvestCandidate[] = report.candidates;
  // The 5000-file cap was never reported, so a large tree looked fully scanned.
  const truncatedLine = report.truncated ? `warn: ${harvestTruncatedNote(target)}` : undefined;
  const scan = { root: target, minCount: harvestOpts.minCount ?? 2, filesScanned: report.filesScanned, belowMinCount: report.belowMinCount, symbolsOnly: report.symbolsOnly };

  if (interactive) {
    // The walkthrough is the display; the table would only repeat it.
    const prompter = (deps.createPrompter ?? (() => createPrompter({ input: process.stdin, output: process.stdout })))();
    try {
      if (truncatedLine) line(io, safeMessage(truncatedLine));
      // The walkthrough (and the editor spawn it shares a module with) loads
      // only here: list, add and normalize start without it.
      const { runHarvestInteractive } = await import('./cmd-review.js');
      return await runHarvestInteractive(
        candidates,
        { ...storeOpts(opts, target, opts.dryRun === true), harvest: scan },
        io,
        prompter,
      );
    } finally {
      prompter.close();
    }
  }

  if (opts.full || (opts.json && opts.add)) {
    // Printed once the add (if any) is done, below: stdout under --json is
    // one document, so a write that fails partway prints only the failure.
  } else if (opts.json) {
    line(io, JSON.stringify(candidates));
  } else if (candidates.length === 0) {
    const { noHarvestCandidatesLine } = await import('./cmd-review.js');
    line(io, dim(noHarvestCandidatesLine(scan)));
  } else {
    const rows = candidates.map((c) => [
      c.canonical,
      c.category,
      String(c.count),
      c.suggestedAliases.join(', '),
      c.evidence[0] ?? '',
    ]);
    io.stdout(renderTable(rows, ['canonical', 'category', 'count', 'suggested aliases', 'evidence'], { pathColumns: [4] }));
  }

  if (truncatedLine) {
    if (json) io.stderr(`lexicon: ${safeMessage(truncatedLine.replace(/^warn: /, ''))}\n`);
    else line(io, safeMessage(truncatedLine));
  }

  let created = 0;
  let merged = 0;
  let filePath: string | undefined;
  if (opts.add && candidates.length > 0) {
    try {
      // One read and one write for the whole list: one addTerm per candidate
      // re-parsed the growing file on every write, so 50 names took seconds.
      // The batch is all or nothing, so a failure leaves nothing half-added.
      const terms: Term[] = candidates.map((c) => ({
        canonical: c.canonical,
        aliases: c.suggestedAliases,
        category: c.category,
        source: c.source,
      }));
      const { file, results } = await addTerms(terms, { ...store, scope: 'project', ...(opts.dryRun ? { dryRun: true } : {}) });
      filePath = file.path;
      for (const r of results) {
        if (r.created) created += 1;
        else merged += 1;
      }
    } catch (err) {
      // A trust refusal names its own next step (fail prints it); any other
      // write failure says, as --json does, that nothing was added. It was
      // thrown raw in text mode, so a user saw `disk full` with no word of
      // whether part of the batch was written.
      if (!json && isProjectTrustError(err)) throw err;
      const message = errorMessage(err);
      const hint = errorNextStep(err);
      const code = EXIT_FAILURE;
      if (json) {
        // The one --json document for a write that failed: the error and the
        // counts (0: the batch writes all or none), never the candidate array.
        const where = filePath ? { path: filePath } : {};
        line(io, JSON.stringify({ ...jsonError(message, hint), added: created + merged, created, merged, ...where }));
      }
      io.stderr(`lexicon: ${safeMessage(message)}\n`);
      if (hint) io.stderr(`lexicon: ${safeMessage(hint)}\n`);
      io.stderr('lexicon: nothing was added: the candidates are written together, so none of them are in the project lexicon\n');
      debugStack(io, err);
      return code;
    }
    const where = filePath ? ` in ${safe(filePath)}` : '';
    const summary = opts.dryRun
      ? `would add ${plural(created, 'new term')}, merge ${merged}${where}; nothing was written`
      : `added ${plural(created, 'new term')}, merged ${merged}${where}`;
    if (json) io.stderr(`${summary}\n`);
    else line(io, opts.dryRun ? summary : green(summary));
    // addTerm(scope: 'project') registers the file as trusted at its new content.
    if (filePath && !json && !opts.dryRun) line(io, dim(`project lexicon trusted (${safe(filePath)})`));
  }
  if (!opts.full && opts.json && opts.add) line(io, JSON.stringify(candidates));
  if (opts.full) {
    const addResult = opts.add ? { added: created + merged, created, merged, ...(filePath ? { path: filePath } : {}), ...(opts.dryRun ? { dryRun: true } : {}) } : {};
    const truncated = report.truncated ? { truncated: true as const, note: harvestTruncatedNote(target) } : {};
    line(io, JSON.stringify(jsonOk({ root: target, candidates, count: candidates.length, ...truncated, ...addResult })));
  }
  return 0;
}
