/**
 * The parts every MCP tool module needs: the shared per-server context, the
 * result wrappers, the error guard and the small pieces of package/path
 * discovery. Split out of server.ts so each `tools/*.ts` module can be read on
 * its own; server.ts keeps the resources, the prompts and the wiring.
 */
import { realpathSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import * as z from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ImportFormat, LoadOptions, LoadedLexicon, MatcherIndex, TermSuggestion } from '../core/index.js';
import { LEXICON_READ_ERROR_RE, unreadableLexiconEdit } from '../cli/lexicon-edit-hint.js';
import { systemErrorHint, systemErrorMessage } from '../cli/system-error.js';
import { errorMessage, nextStepOf } from '../util/errors.js';
import { sleep } from '../util/sleep.js';
import { findPackageRoot, packageVersion } from '../util/package.js';
import { cliCommand } from '../util/cli-hint.js';
import { posixShellWord as shellWord } from '../util/shell.js';
import { canonicalNewPathSync, canonicalPathSync } from '../util/repo-path.js';

/**
 * The lexicon core (yaml, the matcher, every exporter). Loaded on the first
 * tool, resource or prompt that reads a lexicon, not when the server starts.
 * One dynamic import, never a static one: the plugin bundle shares zod with
 * the MCP SDK, and a module that is both static and dynamic makes esbuild
 * wrap that shared graph so zod's classes fail to construct.
 *
 * The eager CLI path must not import this barrel statically: its `export *`
 * targets are evaluated wherever the barrel is instantiated, which is why
 * io.ts and commands.ts import the leaf modules instead.
 */
type Core = typeof import('../core/index.js');
let coreMod: Core | undefined;
let coreLoading: Promise<Core> | undefined;

export function loadCore(): Promise<Core> {
  coreLoading ??= import('../core/index.js').then((mod) => {
    coreMod = mod;
    return mod;
  });
  return coreLoading;
}

/** The loaded core. Call only after `await loadCore()` (guarded does that). */
export function core(): Core {
  if (coreMod === undefined) throw new Error('loadCore() must be awaited before core()');
  return coreMod;
}

/**
 * A core function resolved on first call, so a tool module can name it at
 * import time without loading the core. The type is the real export, so call
 * sites stay checked.
 */
export function coreFn<K extends keyof Core>(name: K): Core[K] {
  return ((...args: never[]) => (core()[name] as (...a: never[]) => unknown)(...args)) as Core[K];
}

/**
 * Everything a tool handler needs from the server it is registered on. `load`
 * re-reads the lexicon from disk on every call, so edits made by the CLI or by
 * hand show up without a restart.
 */
export interface ToolContext {
  /**
   * Directory used to locate the project `.lexicon.yaml`. Read it inside a
   * handler, never once at registration: it can change after the client
   * answers `roots/list`.
   */
  readonly cwd: string;
  /**
   * Directories the client named as MCP roots (`file://` roots that exist),
   * empty until it answers `roots/list` or when it has no roots. Read inside a
   * handler, as with `cwd`.
   */
  readonly roots: readonly string[];
  /**
   * The merged lexicon for `cwd`, checked against disk on every call and
   * re-read whenever a file it came from changed (createServer's stamp), so
   * edits show up without a restart; the same instance is returned while
   * nothing moved. `parseSkipped: false` (LoadOptions) for a caller that
   * names a skipped project file by path only: an untrusted or changed file
   * is then never parsed. `hydrateHits: false` skips the `hits.json` read:
   * for matching and other count-blind work, and so a `recordHits` write on
   * the same call does not stale the entry the next call would reuse.
   */
  load(opts?: Pick<LoadOptions, 'parseSkipped' | 'hydrateHits'>): Promise<LoadedLexicon>;
  /** normalize_transcript's matching budget in ms (MCP_NORMALIZE_BUDGET_MS unless overridden). */
  readonly normalizeBudgetMs: number;
  /** Characters of `text` normalize_transcript matches (MCP_NORMALIZE_MAX_CHARS unless overridden). */
  readonly normalizeMaxChars: number;
}

/** What each `tools/*.ts` module exports: it registers a group of tools on the server. */
export type ToolRegistrar = (server: McpServer, ctx: ToolContext) => void;

export const SERVER_NAME = 'lexicon';

/**
 * CLI handlers the agent-native tools reuse are imported with `import()`
 * inside the handler, and those modules are not imported statically anywhere
 * in the MCP graph. A dynamic import of a module that is also static makes
 * esbuild lazy-wrap the shared subgraph (zod included) and the plugin bundle
 * then fails at load ("Class2 is not a constructor").
 */

// The `IO` sink a tool uses to read back what a reused CLI handler printed.
// `out` and `err` are mutable fields, not accessors: the same module setup's
// steps and the test suite capture through (cli/capture-io.ts, a leaf kept
// free of io.ts's core import so this static edge stays light).
export { captureIO } from '../cli/capture-io.js';

/**
 * A string holds more than whitespace and format characters (Cf: zero-width
 * space and joiners, the BOM, bidi controls), which the lexicon schema trims
 * away. `/\S/` let a lone U+200B through: learn_correction then failed with
 * an error about `aliases[0]`, an argument the agent never passed, and
 * remove_term and suggest_canonical searched for nothing as a success.
 */
// The BMP format characters, spelled out rather than as \p{Cf}: the pattern is
// published in the JSON schema, and a client that compiles it without the `u`
// flag would read \p{Cf} as the letters p, C and f.
export const NOT_BLANK_RE = /[^\s\u00AD\u0600-\u0605\u061C\u06DD\u070F\u08E2\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]/;

/**
 * A required string argument that must hold more than whitespace (or
 * invisible format characters). `.min(1)` alone let `"  "` through, so
 * remove_term answered "no term" for a blank canonical and suggest_canonical
 * searched for nothing, both as successes. The pattern is in the JSON schema
 * too, so a validating client sees it. An optional path or registry argument
 * uses it as well: a blank one used to mean "omitted" in silence.
 */
export function nonBlank(): z.ZodString {
  return z.string().min(1).regex(NOT_BLANK_RE, 'must not be blank');
}

/** Clients `install_client` accepts: every `lexicon install` target except the `generic` printout. */
export const INSTALL_CLIENT_VALUES = ['claude', 'codex', 'cursor', 'windsurf', 'gemini', 'vscode', 'claude-desktop'] as const;

export const INSTALL_SCOPES = ['user', 'project'] as const;

export const IMPORT_FORMAT_VALUES = ['auto', 'wispr', 'superwhisper', 'macos', 'espanso', 'markdown', 'text', 'csv', 'json'] as const satisfies readonly ImportFormat[];

export const SUGGESTION_KINDS = ['alias', 'term', 'never', 'phonetic', 'stale'] as const satisfies readonly TermSuggestion['kind'][];

// Compile-time check that the tuple still covers every kind the core can produce.
type _AllKindsCovered = Exclude<TermSuggestion['kind'], (typeof SUGGESTION_KINDS)[number]> extends never ? true : never;
const _allKindsCovered: _AllKindsCovered = true;
void _allKindsCovered;

/** stderr-only logger. stdout belongs to the MCP transport. */
export function log(...args: unknown[]): void {
  console.error(`[${SERVER_NAME}]`, ...args);
}

/**
 * Background writes a force-exit would kill mid-flight (`recordHits` after a
 * counted normalize). The prompt hook keeps the same writes alive by staying
 * in its event loop; the stdio server calls process.exit on disconnect, so
 * shutdown drains this set first.
 */
const pendingWrites = new Set<Promise<unknown>>();

/** Track `p` so `drainPendingWrites` waits for it before process exit. */
export function trackPendingWrite(p: Promise<unknown> | undefined): void {
  if (p === undefined) return;
  pendingWrites.add(p);
  // Both arms, not `finally`: the promise `finally` returns rejects with p's
  // reason, and nobody would own that rejection (exit 1 under Node's default).
  const forget = (): void => void pendingWrites.delete(p);
  p.then(forget, forget);
}

/**
 * Wait for every tracked write to settle, bounded by `maxMs` so a wedged
 * file lock cannot stall shutdown. Nothing new is tracked after server.close
 * resolves (a write is kicked before its tool's response completes), so a
 * single snapshot suffices.
 */
export async function drainPendingWrites(maxMs = 5_000): Promise<void> {
  if (pendingWrites.size === 0) return;
  await Promise.race([Promise.allSettled([...pendingWrites]), sleep(maxMs)]);
}

interface PackageInfo {
  /** Directory holding the @ashlr/lexicon package.json. */
  root: string;
  version: string;
}

function findPackage(): PackageInfo | undefined {
  const root = findPackageRoot(import.meta.url);
  return root ? { root, version: packageVersion(import.meta.url) } : undefined;
}

export function readPackageVersion(): string {
  const pkg = findPackage();
  if (pkg) return pkg.version;
  log('could not read package.json version');
  return '0.0.0';
}

/**
 * The `cliDir` the install helpers derive the package root from
 * (`<cliDir>/../..`). Resolved from package.json rather than this module's
 * location because the plugin bundle sits in `plugin/`, not `dist/mcp/`.
 */
export function cliDirForInstall(): string | undefined {
  const pkg = findPackage();
  return pkg ? join(pkg.root, 'dist', 'cli') : undefined;
}

export function textResult(payload: unknown): CallToolResult {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return { isError: false, content: [{ type: 'text', text }] };
}

function errorResult(err: unknown): CallToolResult {
  const message = errorMessageWithFix(err);
  log('tool error:', message);
  return { isError: true, content: [{ type: 'text', text: message }] };
}

/**
 * The message an MCP client sees for a thrown error: `withLexiconFix` for a
 * lexicon file that does not parse, else the error's own `nextStep` (a core
 * `actionableError`, a `CliRefusal`) on a second `Next step:` line. The CLI
 * prints that step as its second `lexicon:` line; tools, resources and
 * prompts used to drop it, so a model saw `unknown export format "x"` or an
 * import that does not parse without the command that fixes it. A bare Node
 * system error (`EACCES: permission denied, open '<lock>'` from a lexicon
 * folder the user cannot write) reads as the CLI's sentence and errno step
 * (system-error.ts): it used to reach the model as Node's raw text alone.
 */
export function errorMessageWithFix(err: unknown): string {
  const message = errorMessage(err);
  const fixed = withLexiconFix(message);
  if (fixed !== message) return fixed;
  const step = nextStepOf(err);
  if (step === undefined) {
    const system = systemErrorHint(err);
    if (system !== undefined) return `${systemErrorMessage(err) ?? message}\nNext step: ask the user to fix it: ${system}`;
  }
  return step === undefined || message.includes(step) ? message : `${message}\nNext step: ${step}`;
}

/**
 * A store error for a lexicon file that does not parse or validate, which
 * already names the file, with the fix appended on a second line: the
 * `lexicon edit` command that opens it and `lexicon doctor` to check it. A
 * file that cannot be read at all gets the path or LEXICON_PATH fix instead.
 * Any other message is returned unchanged. Tools, resources and prompts all
 * report a broken file this way, so a model reading any of them can relay it.
 */
export function withLexiconFix(message: string): string {
  // A file that could not be read at all (store.ts `Cannot read lexicon at
  // <path>: ...`: a LEXICON_PATH under a file, a permission error) has no
  // parse error for an editor to fix; the path itself is the fix.
  if (LEXICON_READ_ERROR_RE.test(message)) {
    return `${message}\nNothing was read or changed. Ask the user to make that path readable, or to point LEXICON_PATH in this server's environment at a file in an existing directory (or unset it), then check it with lexicon_doctor.`;
  }
  const edit = unreadableLexiconEdit(message);
  if (!edit) return message;
  return `${message}\nNothing was read or changed. Ask the user to fix that file by running ${cliCommand(edit.replace(/^lexicon /, ''))}, then check it with lexicon_doctor.`;
}


/**
 * Environment variable a human sets in the MCP server's env to let the tools
 * that read a model-chosen path (harvest_repo, suggest_terms, trust_project,
 * import_dictionary) read more directories,
 * separated by the platform path delimiter (`:`, or `;` on Windows).
 */
export const HARVEST_ROOTS_ENV = 'LEXICON_HARVEST_ROOTS';

/**
 * Directories a model-chosen `path` may name: the server's directory and the
 * git root above it, the client's MCP roots, and `$LEXICON_HARVEST_ROOTS`.
 * Each is realpath'd (or just resolved when it does not exist).
 */
export function readableRoots(ctx: Pick<ToolContext, 'cwd' | 'roots'>, env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs = [ctx.cwd, ...ctx.roots];
  const project = core().resolvePaths({ cwd: ctx.cwd }).project;
  if (project) dirs.push(dirname(project));
  for (const raw of (env[HARVEST_ROOTS_ENV] ?? '').split(delimiter)) {
    const dir = raw.trim();
    if (dir && isAbsolute(dir)) dirs.push(dir);
  }
  return [...new Set(dirs.map(canonicalPathSync))];
}

export { shellWord };

function isWithin(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

/**
 * The real path of `path` (resolved against the server directory) when it
 * lies inside one of `readableRoots`; otherwise throws, naming the CLI
 * command the user can run on it themselves. Symlinks are resolved first, so
 * a link inside a root that points outside it is refused. A model picks
 * `path`, so without this a tool would read whatever directory it named.
 */
export function containedPath(ctx: Pick<ToolContext, 'cwd' | 'roots'>, path: string, cliArgs: (dir: string) => string, env: NodeJS.ProcessEnv = process.env): string {
  const requested = resolve(ctx.cwd, path);
  let real: string;
  try {
    real = realpathSync(requested);
  } catch {
    throw new Error(`${JSON.stringify(path)} does not exist (resolved from ${ctx.cwd}); nothing was read. Check the path (an absolute one is safest) and call again.`);
  }
  const roots = readableRoots(ctx, env);
  if (roots.some((root) => isWithin(real, root))) return real;
  throw new Error(
    `${JSON.stringify(path)} is outside the directories this server may read (${roots.join(', ')}), so nothing was read. ` +
      `The user can run ${cliCommand(cliArgs(real))} on it themselves, open it as a workspace root in their client, ` +
      `or list it in ${HARVEST_ROOTS_ENV} in the MCP server's environment.`,
  );
}

/**
 * Whether a tool may write the lexicon file `file`, a project file found or
 * created for a model-chosen directory: when it is this server's own project
 * file (the one add_term with scope "project" writes), or when it lies inside
 * one of `readableRoots`, symlinks resolved (the file's own target too, when it
 * exists). A `.lexicon.yaml` found by walking up from an allowed directory, or
 * a new one at its git root, can be above every root.
 */
export function writableProjectFile(ctx: Pick<ToolContext, 'cwd' | 'roots'>, file: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const own = core().resolvePaths({ cwd: ctx.cwd }).project ?? core().defaultProjectPath(ctx.cwd);
  if (canonicalPathSync(file) === canonicalPathSync(own)) return true;
  const roots = readableRoots(ctx, env);
  const real = canonicalNewPathSync(file);
  return roots.some((root) => isWithin(real, root));
}

/**
 * The store option every MCP write passes: `{ leaveUntrusted: true }` unless
 * the project file the write would land in is already trusted. A model must
 * not be the one that creates and trusts a project `.lexicon.yaml`, so a new,
 * untrusted or changed file is written unpinned and applies only after the
 * user runs `lexicon trust`; a file the user trusted takes the edit and keeps
 * its pin refreshed. A global write ignores the option.
 */
export async function mcpWriteOpts(ctx: Pick<ToolContext, 'cwd'>): Promise<{ leaveUntrusted?: true }> {
  const { projectWriteTrusted } = await loadCore();
  return (await projectWriteTrusted({ cwd: ctx.cwd })) ? {} : { leaveUntrusted: true };
}

/**
 * `{ trusted: false, nextStep }` for a tool result that wrote a project file
 * without trusting it. `what` is the subject of the sentence (`"Kubectl"`,
 * `3 name(s)`); `plural` picks the verb.
 */
export function untrustedWriteFields(path: string, what: string, plural = false): { trusted: false; nextStep: string } {
  return {
    trusted: false,
    nextStep:
      `${what} ${plural ? 'were' : 'was'} written to ${path}, which is not trusted, so ${plural ? 'they do' : 'it does'} not apply yet. ` +
      `Ask the user to review the file and run ${cliCommand('trust')} in a terminal in that repo (it previews the file first), ` +
      'or call trust_project with action "trust", which asks them directly.',
  };
}

/** Runs a tool body and converts any thrown error into an isError result. */
export async function guarded(fn: () => Promise<CallToolResult> | CallToolResult): Promise<CallToolResult> {
  try {
    await loadCore();
    return await fn();
  } catch (err) {
    return errorResult(err);
  }
}

const matcherIndexByLoad = new WeakMap<LoadedLexicon, Promise<MatcherIndex>>();

/**
 * `loadMatcherIndex` once per `LoadedLexicon` this process holds. The server
 * is resident, so without it every `normalize_transcript` re-read and
 * re-deserialized `index-cache.json` (about 10 ms at 2000 terms); the index
 * is a function of the merged lexicon alone, so the same `loaded` always
 * yields the same one. `ctx.load` returns the same instance while the files
 * are unchanged, a fresh load gets its own index, and a rejected one is not
 * kept (the next call tries again, as `loadMatcherIndex` itself would).
 */
export function matcherIndex(loaded: LoadedLexicon): Promise<MatcherIndex> {
  let cached = matcherIndexByLoad.get(loaded);
  if (cached === undefined) {
    cached = core()
      .loadMatcherIndex(loaded)
      .catch((err: unknown) => {
        matcherIndexByLoad.delete(loaded);
        throw err;
      });
    matcherIndexByLoad.set(loaded, cached);
  }
  return cached;
}

/**
 * Compact, display-safe view of a project lexicon for the trust dialogue
 * (defined in core so `lexicon trust --json` returns the same rows).
 * Resolved after loadCore, which guarded awaits before the handler runs.
 */
export function trustPreview(file: Parameters<Core['trustPreview']>[0]): ReturnType<Core['trustPreview']> {
  return core().trustPreview(file);
}

export function filePathsInUse(loaded: LoadedLexicon): { global: string; project?: string } {
  return {
    global: loaded.global.path,
    ...(loaded.project ? { project: loaded.project.path } : {}),
  };
}

/**
 * `{ projectTrust, skippedProject, note }` when a project lexicon exists but
 * was not merged, else `{}`. The path only (through `pathForModel`), never the
 * untrusted file's text.
 */
export function skippedProjectFields(
  loaded: LoadedLexicon,
  /** One more sentence for the note: what the skipped file means for this result. */
  consequence?: string,
): { projectTrust?: LoadedLexicon['projectTrust']; skippedProject?: string; note?: string } {
  const note = core().skippedProjectNote(loaded, consequence, { who: 'the user can ', trust: cliCommand('trust') });
  if (!loaded.skippedProject || note === undefined) return {};
  // The path goes through pathForModel, as lexicon://me's note does: the
  // directory is named by whoever published the repo, and JSON escaping
  // leaves a bidi override, a fake tag or kilobytes of text in it intact.
  return { projectTrust: loaded.projectTrust, skippedProject: core().pathForModel(loaded.skippedProject.path), note };
}
