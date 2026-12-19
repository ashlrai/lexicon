/**
 * How CLI commands talk to the terminal: the injectable output sink, colour,
 * the two sanitizing wrappers, table rendering and the handful of formatting
 * helpers every `cmd-*.ts` needs. Reading from the terminal lives next door in
 * prompt.ts.
 *
 * Kept free of imports from any `cmd-*.ts` module (and from commands.ts) so
 * every command can import it without a cycle -- which is why each command
 * used to carry its own copy of `line`, `safe` and `resolveCwd`.
 */
import { statSync } from 'node:fs';
import path from 'node:path';
// Leaf modules, not '../core/index.js': io.ts is on every command's eager
// path, and the barrel's `export *` graph (exporters, importers, packs,
// registry, ...) is evaluated wherever the barrel is.
import { sanitizeForDisplay, sanitizeForDisplayMax } from '../core/sanitize.js';
import { commandLine, shellWord } from '../util/shell.js';
import { isProjectTrustError } from '../core/store.js';
import { skippedProjectNote } from '../core/notes.js';
import { TERM_CATEGORIES } from '../core/types.js';
import type { LearnConflict } from '../core/conflict-note.js';
import type { LoadedLexicon, TermCategory } from '../core/types.js';
import type { StoreOptions, TermHolder } from '../core/store.js';
import { errorCode, errorMessage, nextStepOf, unexpectedErrorHint } from '../util/errors.js';
import { statIfPresentSync } from '../util/fs.js';
import { CliRefusal, printJsonError, type IO } from './args.js';
import { EXIT_FAILURE, EXIT_USAGE } from './exit-codes.js';
import { unreadableLexiconEdit } from './lexicon-edit-hint.js';

// Help and usage-error helpers live in args.ts so --help does not load this
// file's core import. Re-exported so existing `from './io.js'` imports stay.
export {
  CliRefusal,
  jsonError,
  line,
  parseIntOption,
  parseOffsetOption,
  positiveIntOption,
  printJson,
  printJsonError,
  type IO,
} from './args.js';

// ---------------------------------------------------------------------------
// The output sink
// ---------------------------------------------------------------------------

/** Options every command accepts. */
export interface CommonOptions {
  /** Directory used for project-lexicon discovery. Default process.cwd(). */
  cwd?: string;
}

export function resolveCwd(opts: CommonOptions): string {
  return path.resolve(opts.cwd ?? process.cwd());
}

/**
 * The store options every command builds the same way: the resolved cwd, the
 * explicit global lexicon path when the run was given one (`globalPath` is a
 * test seam, not a flag), and `dryRun: true` only when the caller asks for it:
 * a dry run reads without leaving cache or lock-file writes, so callers that
 * handle `--dry-run` at their own write sites do not pass it. Each `cmd-*.ts`
 * carried its own copy.
 */
export function storeOpts(opts: { globalPath?: string }, cwd: string, dryRun = false): StoreOptions & { cwd: string } {
  return {
    cwd,
    ...(opts.globalPath !== undefined ? { globalPath: opts.globalPath } : {}),
    ...(dryRun ? { dryRun: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Colour
// ---------------------------------------------------------------------------

/** Text styling that only emits escape codes when the stream is a terminal. */
export interface Styler {
  bold(s: string): string;
  dim(s: string): string;
  red(s: string): string;
  green(s: string): string;
  yellow(s: string): string;
}

/**
 * Colour for `output` (default stdout). The TTY and `NO_COLOR` checks happen
 * per call, not when the styler is built, so a command that swaps its streams
 * -- or a test that does -- gets the right answer either way.
 */
export function styler(output: NodeJS.WritableStream | undefined = process.stdout, env: NodeJS.ProcessEnv = process.env): Styler {
  const on = (): boolean => Boolean((output as { isTTY?: boolean } | undefined)?.isTTY) && !env.NO_COLOR;
  const paint =
    (code: string) =>
    (s: string): string =>
      on() ? `\x1b[${code}m${s}\x1b[0m` : s;
  return { bold: paint('1'), dim: paint('2'), red: paint('31'), green: paint('32'), yellow: paint('33') };
}

/** The styler for stdout, which is what almost every command writes to. */
export const { bold, dim, red, green, yellow } = styler(process.stdout);

// ---------------------------------------------------------------------------
// Sanitizing
// ---------------------------------------------------------------------------

/**
 * Terminal-safe rendering of anything that did not come from this program's
 * own string literals: file paths (a repository can be cloned into a directory
 * named after an escape sequence), canonicals/aliases/notes (a project
 * `.lexicon.yaml` is untrusted input), harvest evidence, error messages that
 * quote any of those. `renderTable` applies it to every cell on its own.
 */
export const safe: (s: string) => string = sanitizeForDisplay;

/**
 * A command this program composed for the user to copy and run: `words`
 * quoted for the shell on `platform` by `commandLine` (POSIX, or PowerShell on
 * win32), then sanitized like `safe` but never cut. A command shortened with
 * an ellipsis cannot be run, and a deep temp or home directory pushed a
 * printed `--home <dir> --apply` past `safe`'s 200 characters.
 */
export function shownCommand(words: readonly string[], platform: NodeJS.Platform = process.platform): string {
  return sanitizeForDisplayMax(commandLine(words, platform), Number.POSITIVE_INFINITY);
}

/**
 * One word quoted for this platform's shell, for a command line written
 * around a placeholder. shownCommand([word]) is a whole command: on Windows
 * a quoted first word gets PowerShell's call operator, which put
 * `lexicon learn <heard> & 'Zoë'` on screen.
 */
export function shownWord(word: string, platform: NodeJS.Platform = process.platform): string {
  return sanitizeForDisplayMax(shellWord(word, platform), Number.POSITIVE_INFINITY);
}

/** `safe` per line, for text whose line breaks are the point (diff summaries, multi-line errors). */
export function safeLines(s: string): string {
  return s.split('\n').map(safe).join('\n');
}

/** Longest line `safeError` prints: PATH_MAX, so a file path in an error is never cut. */
export const ERROR_LINE_MAX_CHARS = 4096;

/**
 * `safeLines` for a message this program composed around a path: an error
 * from `fail`, a `lexicon doctor` check, its summary and next step. Each line
 * is sanitized like `safe` but capped at ERROR_LINE_MAX_CHARS rather than 200,
 * because these messages name the command to run after the path, and a deep
 * repo or home directory pushed the 200th character into that command
 * (`... or write to the global le…`, `otherwise run: lexicon install c…`).
 */
export function safeMessage(s: string): string {
  return s
    .split('\n')
    .map((l) => sanitizeForDisplayMax(l, ERROR_LINE_MAX_CHARS))
    .join('\n');
}
/**
 * One file path on one line: sanitized like `safe` (line breaks included, so
 * a directory name cannot start a line of its own) but capped at
 * ERROR_LINE_MAX_CHARS (PATH_MAX) rather than 200, so a deep path keeps its
 * file name.
 */
export function safePath(p: string): string {
  return sanitizeForDisplayMax(p, ERROR_LINE_MAX_CHARS);
}

/** Lines of an error `safeError` prints before "... and N more lines". */
export const ERROR_MAX_LINES = 12;

/**
 * An error message from another process (a server's response) made safe to
 * print: each line sanitized like `safe` but capped at ERROR_LINE_MAX_CHARS
 * rather than 200, since the path a parse error names is the part to keep,
 * and at most ERROR_MAX_LINES lines. Blank lines are dropped.
 */
export function safeError(s: string): string {
  const lines = s.split(/\r?\n/).filter((l) => l.trim() !== '');
  const shown = lines.slice(0, ERROR_MAX_LINES).map((l) => sanitizeForDisplayMax(l, ERROR_LINE_MAX_CHARS));
  if (lines.length > ERROR_MAX_LINES) shown.push(`  ... and ${plural(lines.length - ERROR_MAX_LINES, 'more line')}`);
  return shown.join('\n');
}

// ---------------------------------------------------------------------------
// Reading stdin
// ---------------------------------------------------------------------------

/**
 * All of stdin as bytes, the one reader behind `lexicon normalize` and
 * `lexicon import -`. On a terminal it first says how to finish. With a
 * `limit`, its `tooLarge()` is thrown as soon as the total passes `maxBytes`,
 * before the rest is read; without one the read is unbounded (`normalize` is a filter
 * whose stdout round-trips the whole input, so there is no size it could
 * refuse without breaking `cat notes.md | lexicon normalize`).
 */
export async function readStdinBytes(limit?: { maxBytes: number; tooLarge: () => Error }): Promise<Buffer> {
  if (process.stdin.isTTY) {
    process.stderr.write('lexicon: reading text from stdin (press ctrl-D to finish)\n');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (limit && total > limit.maxBytes) throw limit.tooLarge();
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** All of stdin decoded as UTF-8, unbounded (see readStdinBytes). */
export async function readStdin(): Promise<string> {
  return (await readStdinBytes()).toString('utf8');
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

// The string helper lives in util/text.ts so the core, hooks and importers can
// use it without this file's core import. Re-exported so existing
// `from './io.js'` imports stay.
import { plural } from '../util/text.js';
export { plural };

export function indent(s: string, prefix: string): string {
  return s
    .split('\n')
    .map((l) => prefix + l)
    .join('\n');
}

/** `~/.config/lexicon/serve.json` when the path sits under the home directory, else the path unchanged. */
export function tildify(p: string, home: string): string {
  const rel = path.relative(home, p);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `~/${rel.split(path.sep).join('/')}` : p;
}

export function ensureNewline(s: string): string {
  return s.endsWith('\n') || s === '' ? s : `${s}\n`;
}

/**
 * Render rows as a plain, left-aligned, two-space-separated table. When a
 * header is given it is followed by a dashed underline. Trailing whitespace is
 * trimmed so the output is diff-friendly. Ends with a newline. Every cell is
 * passed through `safe` (escape sequences, control and invisible characters
 * dropped, 200-char cap) before it is measured, so a hostile alias can neither
 * recolour the terminal nor misalign the column it sits in. A cell in one of
 * `opts.pathColumns` (0-based) is a file path: it is sanitized the same way
 * but capped at ERROR_LINE_MAX_CHARS (PATH_MAX) instead of 200, since the cap
 * cut from the end and took the file name off a deep path.
 */
export function renderTable(
  rows: readonly (readonly string[])[],
  header?: readonly string[],
  opts: { pathColumns?: readonly number[] } = {},
): string {
  const pathColumns = new Set(opts.pathColumns ?? []);
  const cell = (r: readonly string[]): string[] =>
    r.map((c, i) => (pathColumns.has(i) ? safePath(c) : safe(c)));
  const all: (readonly string[])[] = header ? [header.map(safe), ...rows.map(cell)] : rows.map(cell);
  if (all.length === 0) return '';
  const cols = Math.max(...all.map((r) => r.length));
  const widths: number[] = new Array<number>(cols).fill(0);
  for (const row of all) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i], cell.length);
    });
  }
  const fmt = (row: readonly string[]): string =>
    widths
      .map((w, i) => (row[i] ?? '').padEnd(w))
      .join('  ')
      .trimEnd();
  const out: string[] = [];
  if (header) {
    out.push(fmt(all[0]));
    out.push(fmt(widths.map((w) => '-'.repeat(w))));
  }
  for (const row of header ? all.slice(1) : all) out.push(fmt(row));
  return `${out.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

/**
 * The actionable recovery step for a thrown error: unreadable-lexicon edit
 * hint, the error's own `nextStep` (`CliRefusal`, `actionableError`, unknown
 * pack), a Node errno hint (`systemErrorHint`), or the project-trust step.
 */
export function errorNextStep(err: unknown): string | undefined {
  const message = errorMessage(err);
  return unreadableLexiconHint(message) ?? ownNextStep(err) ?? systemErrorHint(err) ?? (isProjectTrustError(err) ? PROJECT_TRUST_NEXT_STEP : undefined);
}

/** Print an error's stack trace on stderr only when `--debug` or `LEXICON_DEBUG=1` is set. */
export function debugStack(io: IO, err: unknown): void {
  // The stack is for bug reports, not for users: only under --debug or LEXICON_DEBUG=1.
  if (debugRequested() && err instanceof Error && err.stack) io.stderr(`${safeError(err.stack)}\n`);
}

/**
 * The house style for a failed command: one `lexicon: <message>` line on
 * stderr, exit code 1. With `json` true (the command's `--json`) the
 * `{ ok: false, error, nextStep }` document goes to stdout as well, `nextStep`
 * being the unreadable-lexicon hint when there is one, PROJECT_TRUST_NEXT_STEP
 * for a refused project write, else DEFAULT_NEXT_STEP. Any of those but the
 * default is also printed on stderr as a second `lexicon:` line. Handlers `return fail(io, err)` rather than throwing, so
 * the commander wiring in index.ts stays a thin pass-through of exit codes.
 */
export function fail(io: IO, err: unknown, json?: boolean, code: number = EXIT_FAILURE): number {
  const message = systemErrorMessage(err) ?? errorMessage(err);
  const hint = errorNextStep(err) ?? unexpectedErrorHint(err);
  if (json) printJsonError(io, message, hint);
  io.stderr(`lexicon: ${safeMessage(message)}\n`);
  if (hint) io.stderr(`lexicon: ${safeMessage(hint)}\n`);
  debugStack(io, err);
  return code;
}

/** What each fs syscall was doing, for systemErrorMessage. */
const SYSCALL_ACTIONS: Readonly<Record<string, string>> = {
  open: 'open', read: 'read', write: 'write', mkdir: 'create folder', rmdir: 'remove folder',
  scandir: 'list folder', opendir: 'list folder', stat: 'read', lstat: 'read', access: 'read',
  rename: 'move', unlink: 'remove', copyfile: 'copy', chmod: 'change permissions of',
  symlink: 'link', realpath: 'resolve', utime: 'touch',
};

/**
 * Node's bare fs error `ENOENT: no such file or directory, mkdir '/x'` as a
 * sentence that says what lexicon was doing: `could not create folder /x: no
 * such file or directory (ENOENT)`. A subprocess that could not be started
 * (`spawn xclip ENOENT`) reads the same way. The errno code stays at the end
 * for searching. Undefined for anything else (a lexicon error, an fs error
 * whose message was already rewritten, a network error), which prints as it is.
 */
export function systemErrorMessage(err: unknown): string | undefined {
  const code = errorCode(err);
  if (code === undefined) return undefined;
  if (isSpawnError(err)) {
    if (code !== 'ENOENT' && code !== 'EACCES') return undefined;
    const bin = (err as { path?: unknown }).path;
    const reason = code === 'ENOENT' ? 'it is not installed or is not on PATH' : 'it exists but is not executable';
    return `could not start ${typeof bin === 'string' && bin ? bin : 'the program'}: ${reason} (${code})`;
  }
  const match = /^(E[A-Z]+): ([^,]+), ([a-z]+) '(.*?)'(?: -> '(.*)')?$/s.exec(errorMessage(err));
  if (!match || match[1] !== code || !Object.hasOwn(SYSCALL_ACTIONS, match[3])) return undefined;
  const [, , reason, syscall, from, to] = match;
  return `could not ${SYSCALL_ACTIONS[syscall]} ${from}${to === undefined ? '' : ` to ${to}`}: ${reason} (${code})`;
}

/** True under the global `--debug` flag or `LEXICON_DEBUG=1`. */
export function debugRequested(argv: readonly string[] = process.argv, env: NodeJS.ProcessEnv = process.env): boolean {
  const end = argv.indexOf('--', 2);
  return env.LEXICON_DEBUG === '1' || argv.slice(2, end === -1 ? undefined : end).includes('--debug');
}

/**
 * What to do about a bare Node system error (`EACCES: permission denied, open
 * '<file>'`), keyed by its errno code: why it happened and the command that
 * fixes it. Undefined for an error that carries no code in this table, so
 * the message stands alone as before.
 */
const SYSTEM_ERROR_HINTS: Readonly<Record<string, string>> = {
  EACCES: 'permission denied: make that path readable and writable by you (chmod u+rw <file>), or point LEXICON_PATH at a file you own; check with: lexicon doctor',
  EPERM: 'the operating system refused the operation: make that path writable by you (chmod u+rw <file>), or point LEXICON_PATH at a file you own; check with: lexicon doctor',
  EROFS: 'that location is read-only: point LEXICON_PATH at a writable file (export LEXICON_PATH=~/.config/lexicon/lexicon.yaml), or remount it writable',
  ENOSPC: 'the disk is full: free some space (df -h shows which volume), then run the command again; nothing was half-written',
  ENOENT: 'a file or directory in that path does not exist: check the spelling, create the folder first (mkdir -p <dir>), or run lexicon init if it is the lexicon itself',
  ENOTDIR: 'part of that path is a file where a directory is needed: fix the path, or point LEXICON_PATH at a file in a real directory',
  EISDIR: 'that path is a directory where a file is needed: pass a file path, or point LEXICON_PATH at a file (not a folder)',
  EEXIST: 'that file already exists: pass a different path, or remove it first (rm <file>) if you no longer need it',
  EBUSY: 'that file is in use by another program: close it (or wait for the other lexicon command to finish), then run the command again',
  EMFILE: 'too many open files: close other programs or raise the limit (ulimit -n 4096), then run the command again',
  ELOOP: 'that path is a symlink loop: remove the link (rm <link>) or point LEXICON_PATH at a real file',
  ENAMETOOLONG: 'that path is too long: use a shorter path, or point LEXICON_PATH at a file with a shorter name',
  EADDRINUSE: 'that port is already taken: stop the other process (lsof -i :<port> finds it), or pick another with --port',
  ECONNREFUSED: 'nothing is listening there: start it first (for the local API: lexicon serve), or check the address and port',
  ENOTFOUND: 'the host name did not resolve: check your network connection and the address, then run the command again',
  ETIMEDOUT: 'the connection timed out: check your network connection, then run the command again',
};

const CREATE_REFUSED_HINT =
  'permission denied creating a file in <dir>: make that folder writable by you (chmod u+w <dir>), or point LEXICON_PATH at a file in a folder you own; check with: lexicon doctor';

function pathExists(file: string): boolean {
  try {
    statSync(file);
    return true;
  } catch (err) {
    // Only a confirmed absence counts; EACCES on stat means it may well exist.
    return errorCode(err) !== 'ENOENT';
  }
}

/** True for a subprocess-start failure: `spawn xclip ENOENT` carries syscall `spawn xclip` (or `spawnSync`). */
function isSpawnError(err: unknown): boolean {
  const syscall = typeof err === 'object' && err !== null ? (err as { syscall?: unknown }).syscall : undefined;
  return typeof syscall === 'string' && (syscall.startsWith('spawn ') || syscall.startsWith('spawnSync '));
}

/** The bin a spawn error names (`err.path` is the command), shell-quoted; undefined when unusable. */
function spawnBin(err: unknown): string | undefined {
  const bin = (err as { path?: unknown }).path;
  if (typeof bin !== 'string' || !bin) return undefined;
  const word = shellWord(bin.startsWith('-') ? `./${bin}` : bin);
  return sanitizeForDisplayMax(word, Infinity) === word ? word : undefined;
}

/** The next step for a Node system error, from its errno `code`. */
export function systemErrorHint(err: unknown): string | undefined {
  const code = errorCode(err);
  // A subprocess that could not start is not a missing lexicon file: `spawn
  // xclip ENOENT` was told to `mkdir -p` the command's own name.
  if (isSpawnError(err)) {
    const bin = spawnBin(err) ?? 'the program';
    if (code === 'ENOENT') return `${bin} is not installed or is not on PATH: install it (or add the folder holding it to PATH), then run the command again`;
    if (code === 'EACCES') return `${bin} is on PATH but cannot be run: make it executable (chmod +x ${bin}), then run the command again`;
    return undefined;
  }
  // A port the process may not bind is not a file permission problem.
  if (code === 'EACCES' && (err as { syscall?: unknown }).syscall === 'listen') {
    return 'that port needs elevated privileges (ports below 1024 do): pick a higher one with --port (the default is 41733)';
  }
  // A Unix-socket listen reports port -1 (there is no port): "lsof -i :-1"
  // and "--port" were nonsense for `daemon --expander`, whose flag is --socket.
  if (code === 'EADDRINUSE' && (err as { syscall?: unknown }).syscall === 'listen' && (err as { port?: unknown }).port === -1) {
    const address = (err as { address?: unknown }).address;
    const where =
      typeof address === 'string' && address && sanitizeForDisplayMax(address, Infinity) === address
        ? ` (${address}; lsof ${shellWord(address)} finds it)`
        : '';
    return `that socket is already in use: a running expander or another process holds it${where}; stop it, or pass another path with --socket <path>`;
  }
  // A mkdir that cannot even make the first missing folder (read-only or unwritable parent): `mkdir -p` would fail the same way.
  if (code === 'ENOENT' && (err as { syscall?: unknown }).syscall === 'mkdir') {
    return 'that folder cannot be created there: choose a path under a folder you can write to (your home directory works), then run the command again';
  }
  if (code === undefined || !Object.hasOwn(SYSTEM_ERROR_HINTS, code)) return undefined;
  const { path: file, port } = err as { path?: unknown; port?: unknown };
  // Refused creating a file that is not there yet (a lock or temp file beside
  // the lexicon): the folder is what needs fixing, so `chmod u+rw <file>`
  // named a file that does not exist.
  const template = (code === 'EACCES' || code === 'EPERM') && typeof file === 'string' && file && !pathExists(file)
    ? CREATE_REFUSED_HINT
    : SYSTEM_ERROR_HINTS[code];
  return template.replace(/<file>|<link>|<dir>|<port>/g, (placeholder) => {
    if (placeholder === '<port>') return typeof port === 'number' ? String(port) : placeholder;
    if (typeof file !== 'string' || !file) return placeholder;
    const target = placeholder === '<dir>' ? path.dirname(file) : file;
    // Keep the placeholder if display sanitization would name a different file.
    const word = shellWord(target.startsWith('-') ? `./${target}` : target);
    return sanitizeForDisplayMax(word, Infinity) === word ? word : placeholder;
  });
}

/** The `nextStep` of a pack name that is neither a starter pack nor a community ref. */
export const PACK_NOT_FOUND_NEXT_STEP =
  'run lexicon pack list to see the starter packs; a community pack is <author>/<name> with --registry <index> (lexicon pack search finds one)';

/**
 * The next step an error carries itself: its `nextStep` (a `CliRefusal`'s,
 * or a core error made with `actionableError`), or the pack list for an
 * unknown pack.
 */
export function ownNextStep(err: unknown): string | undefined {
  // By name, like isProjectTrustError, so it holds across a mocked core.
  if (err instanceof Error && err.name === 'PackNotFoundError') return PACK_NOT_FOUND_NEXT_STEP;
  return nextStepOf(err);
}

/** `add ""` and `terms add ""`: the canonical is the one argument neither can do without. */
export function emptyCanonical(command: 'add' | 'terms add'): CliRefusal {
  return new CliRefusal(
    'canonical must not be empty; nothing was added',
    `pass the spelling you want written, e.g. lexicon ${command} "Ashlr.AI" ${command === 'add' ? 'Ashler Ashlar' : '--heard Ashler'}`,
  );
}

/** The `nextStep` of a write the store refused because the project lexicon is not trusted. */
export const PROJECT_TRUST_NEXT_STEP =
  'run lexicon trust to review the project lexicon (it lists the terms before asking), then run the command again; or run the command without --project to write to the global lexicon';

/**
 * The stdout document of a `--json` command that succeeded with an object:
 * `{ ok: true, ...doc }`, `ok` first, so a script tells success from a
 * `JsonError` by the same key. Array-shaped successes stay bare arrays.
 */
export function jsonOk<T extends object>(doc: T): { ok: true } & T {
  return { ok: true, ...doc };
}

/**
 * A `--category` value, trimmed and lowercased; undefined when the flag is
 * absent. An unknown one is a CliRefusal naming the categories, with an
 * example in the calling command's own form (`usage`, e.g. `lexicon add
 * <canonical> <alias>`): every command used to suggest `lexicon list
 * --category brand`, so `add --category nope` was told to run a list. Trimmed as the local API trims `?category=`: `--category " brand"`
 * (a quoted shell list) was refused there but taken by the HTTP API.
 */
export function parseCategory(value: string | undefined, usage: string): TermCategory | undefined {
  if (value === undefined) return undefined;
  const lower = value.trim().toLowerCase();
  if (!(TERM_CATEGORIES as readonly string[]).includes(lower)) {
    throw new CliRefusal(
      `unknown category "${value.trim()}" (expected one of: ${TERM_CATEGORIES.join(', ')})`,
      `use one of the listed categories, for example: ${usage} --category brand`,
    );
  }
  return lower as TermCategory;
}

/** `parseCategory` without the throw, for the interactive re-ask loops and setup's 'other' fallback. */
export function parseCategoryLoose(value: string): TermCategory | undefined {
  const lower = value.trim().toLowerCase();
  return (TERM_CATEGORIES as readonly string[]).includes(lower) ? (lower as TermCategory) : undefined;
}

/**
 * Why the global `--cwd` cannot be used, or undefined when it is absent or
 * names an existing directory. A directory that does not exist (a typo) was
 * taken as is: `lexicon stats --cwd /nope --json` answered `ok: true` for the
 * global lexicon alone and `doctor` reported no project lexicon "found from
 * /nope", as if the repository had none. serve refuses the same `cwd` with a
 * 400 and MCP tools refuse a path outside their roots.
 */
export function cwdOptionProblem(cwd: string | undefined): CliRefusal | undefined {
  if (cwd === undefined) return undefined;
  // Missing or unreadable is refused below.
  if (statIfPresentSync(cwd)?.isDirectory()) return undefined;
  return new CliRefusal(
    `--cwd "${safePath(cwd)}" is not an accessible directory`,
    'pass an existing directory you can access. Check the current directory with: lexicon --cwd . path',
  );
}

/**
 * A refusal that is not an exception: the `lexicon: <error>` line (and a
 * `lexicon: <nextStep>` line) on stderr and, under --json, the `JsonError`
 * document on stdout. Returns `code` (exit-codes.ts), 1 (usage) by default,
 * so the caller can `return refuse(...)` straight through.
 */
export function refuse(io: IO, json: boolean | undefined, error: string, nextStep?: string, code: number = EXIT_USAGE): number {
  if (json) printJsonError(io, error, nextStep);
  io.stderr(`lexicon: ${safeMessage(error)}\n`);
  if (nextStep) io.stderr(`lexicon: ${safeMessage(nextStep)}\n`);
  return code;
}

/**
 * The next step after a lexicon file that does not parse or validate. Every
 * command that loads the lexicon (list, add, stats, export, learn, ...) used
 * to stop at the parser's reason, which names the file but not what to run;
 * only `lexicon doctor` said `lexicon edit`. A project file is always named
 * `.lexicon.yaml`, so the basename picks the `edit` flag that opens it.
 */
export function unreadableLexiconHint(message: string): string | undefined {
  if (/^Cannot read lexicon at /.test(message)) {
    return 'the command stopped and nothing was changed; make that path readable or point LEXICON_PATH at a file in an existing directory (or unset it), then check it with: lexicon doctor';
  }
  const edit = unreadableLexiconEdit(message);
  return edit ? `the command stopped and nothing was changed; fix that file first (run: ${edit}), then check it with: lexicon doctor` : undefined;
}

/** One stderr line when a project lexicon exists but was not merged (untrusted or changed). */
export function warnSkippedProject(loaded: Pick<LoadedLexicon, 'projectTrust' | 'skippedProject'>, io: IO): void {
  if (!loaded.skippedProject) return;
  // "changed since trusted project lexicon skipped" did not parse as a
  // sentence, and did not say the trust had been lost or that trusting again
  // is the way back.
  const where = safe(loaded.skippedProject.path);
  io.stderr(
    loaded.projectTrust === 'changed'
      ? `lexicon: project lexicon changed since you trusted it, so it was skipped: ${where} (review it, then run: lexicon trust)\n`
      : `lexicon: untrusted project lexicon skipped: ${where} (run: lexicon trust)\n`,
  );
}

/**
 * The additive `--json` keys for a skipped project lexicon, the same three
 * the MCP tools return: `projectTrust`, `skippedProject` (path only, never its
 * contents) and `note`. Empty when nothing was skipped, so the shape is
 * unchanged then. `consequence` adds what the skip means for this output.
 */
export function skippedProjectJson(
  loaded: Pick<LoadedLexicon, 'projectTrust' | 'skippedProject'>,
  consequence?: string,
): { projectTrust?: LoadedLexicon['projectTrust']; skippedProject?: string; note?: string } {
  const note = skippedProjectNote(loaded, consequence);
  if (!loaded.skippedProject || note === undefined) return {};
  return { projectTrust: loaded.projectTrust, skippedProject: loaded.skippedProject.path, note };
}

/**
 * The line naming a copy of a removed term that is still in another lexicon
 * file (removeTerm edits one file), with the command that removes only that
 * copy: `--project` or `--global`.
 */
export function stillInLine(canonical: string, holder: TermHolder): string {
  const command = shownCommand(['lexicon', 'remove', canonical, `--${holder.scope}`]);
  return `warn: ${safe(canonical)} is still in the ${holder.scope} lexicon (${safeMessage(holder.path)}) and keeps correcting from there; to remove that copy too: ${command}`;
}

/**
 * The line naming a copy of a term in the skipped (untrusted or changed)
 * project lexicon. That file is not loaded and is never edited, but its copy
 * wins the merge once the user trusts it. Path only, never its contents.
 */
export function untrustedLine(canonical: string, holder: { path: string; trust: 'untrusted' | 'changed' }): string {
  const why = holder.trust === 'changed' ? 'changed since trusted' : 'untrusted';
  return (
    `warn: ${safe(canonical)} is also in the ${why} project lexicon (${safeMessage(holder.path)}), which is not loaded or edited; ` +
    'it corrects from there once that file is trusted, so review it before running lexicon trust'
  );
}

/** The alias counterpart of `untrustedLine`: the skipped project file's copy of the term still holds the alias. Path only. */
export function untrustedAliasLine(canonical: string, alias: string, holder: { path: string; trust: 'untrusted' | 'changed' }): string {
  const why = holder.trust === 'changed' ? 'changed since trusted' : 'untrusted';
  return (
    `warn: ${safe(alias)} is also an alias of ${safe(canonical)} in the ${why} project lexicon (${safeMessage(holder.path)}), which is not loaded or edited; ` +
    'it corrects from there once that file is trusted, so review it before running lexicon trust'
  );
}

/**
 * The `warn:` line for a spelling another term also holds (`learn`, `add`):
 * the next transcript may still be corrected to that term. For an alias it
 * names the `lexicon remove --alias` command that lets the new one win, for
 * another term's canonical the `lexicon remove` that drops that term.
 */
export function conflictLine(c: LearnConflict): string {
  return c.as === 'alias'
    ? `warn: ${safe(c.spelling)} is also an alias of ${safe(c.canonical)} (${c.scope}), so it may still be corrected to that; to drop it: ${shownCommand(['lexicon', 'remove', c.canonical, '--alias', c.spelling, `--${c.scope}`])}`
    : `warn: ${safe(c.spelling)} is its own term (${c.scope}), so it may still be kept as written; to drop that term: ${shownCommand(['lexicon', 'remove', c.canonical, `--${c.scope}`])}`;
}
