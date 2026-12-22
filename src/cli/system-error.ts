/**
 * Node system errors (`EACCES: permission denied, open '/x'`, `spawn xclip
 * ENOENT`, `listen EADDRINUSE ...`) as a sentence that says what lexicon was
 * doing, plus the step that fixes it, keyed by errno code. One module so the
 * CLI (`fail`), the MCP tools (`errorMessageWithFix`) and the local API's 500
 * detail read the same: the MCP server and serve used to pass the raw Node
 * text through with no step at all. A leaf, like lexicon-edit-hint.ts, so the
 * MCP server can import it without loading the core barrel.
 */
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { sanitizeForDisplayMax } from '../core/sanitize.js';
import { errorCode, errorMessage, isEnoent } from '../util/errors.js';
import { shellWord } from '../util/shell.js';
import { globalLexiconPath } from '../util/xdg.js';

/** What each fs syscall was doing, for systemErrorMessage. */
const SYSCALL_ACTIONS: Readonly<Record<string, string>> = {
  open: 'open', read: 'read', write: 'write', mkdir: 'create folder', rmdir: 'remove folder',
  scandir: 'list folder', opendir: 'list folder', stat: 'read', lstat: 'read', access: 'read',
  rename: 'move', unlink: 'remove', copyfile: 'copy', chmod: 'change permissions of',
  symlink: 'link', realpath: 'resolve', utime: 'touch',
};

/** The reason for a socket error whose Node message names none (`connect ECONNREFUSED 127.0.0.1:1`). */
const SOCKET_REASONS: Readonly<Record<string, string>> = {
  ECONNREFUSED: 'connection refused', ECONNRESET: 'connection reset', ETIMEDOUT: 'timed out', EHOSTUNREACH: 'host unreachable',
};

/**
 * Node's bare fs error `ENOENT: no such file or directory, mkdir '/x'` as a
 * sentence that says what lexicon was doing: `could not create folder /x: no
 * such file or directory (ENOENT)`. A subprocess that could not be started
 * (`spawn xclip ENOENT`) reads the same way. The errno code stays at the end
 * for searching. Undefined for anything else (a lexicon error, an fs error
 * whose message was already rewritten, an HTTP failure), which prints as it is.
 * A socket that could not listen or connect reads `could not listen on
 * 127.0.0.1:1: permission denied (EACCES)`.
 */
export function systemErrorMessage(err: unknown): string | undefined {
  const code = errorCode(err);
  if (code === undefined) return undefined;
  if (isSpawnError(err)) {
    if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'ETIMEDOUT') return undefined;
    const bin = (err as { path?: unknown }).path;
    const reason = code === 'ENOENT' ? 'it is not installed or is not on PATH' : code === 'EACCES' ? 'it exists but is not executable' : 'it did not finish in time';
    return `could not start ${typeof bin === 'string' && bin ? bin : 'the program'}: ${reason} (${code})`;
  }
  // A socket error (`listen EACCES: permission denied 127.0.0.1:1`, `connect
  // ECONNREFUSED 127.0.0.1:41733`) has no comma, so the fs pattern below never
  // matched it and `serve --port 1` led with Node's own wording. The address
  // comes from the error's fields, not the text: a socket path may hold spaces.
  const { syscall: op, address, port } = err as { syscall?: unknown; address?: unknown; port?: unknown };
  if ((op === 'listen' || op === 'connect') && typeof address === 'string' && address) {
    const where = typeof port === 'number' && port >= 0 ? `${address}:${port}` : address;
    const text = errorMessage(err);
    const prefix = `${op} ${code}`;
    if (!text.startsWith(prefix) || !text.endsWith(where)) return undefined;
    const reason = text.slice(prefix.length, text.length - where.length).replace(/^:\s*/, '').trim() || SOCKET_REASONS[code];
    return `could not ${op === 'listen' ? 'listen on' : 'connect to'} ${where}: ${reason ?? 'failed'} (${code})`;
  }
  const match = /^(E[A-Z]+): ([^,]+), ([a-z]+) '(.*?)'(?: -> '(.*)')?$/s.exec(errorMessage(err));
  if (!match || match[1] !== code || !Object.hasOwn(SYSCALL_ACTIONS, match[3])) return undefined;
  const [, , reason, syscall, from, to] = match;
  return `could not ${SYSCALL_ACTIONS[syscall]} ${from}${to === undefined ? '' : ` to ${to}`}: ${reason} (${code})`;
}


/**
 * What to do about a bare Node system error (`EACCES: permission denied, open
 * '<file>'`), keyed by its errno code: why it happened and the command that
 * fixes it. Undefined for an error that carries no code in this table, so
 * the message stands alone as before.
 *
 * A hint is `[fix, forTheLexicon, forAnyOtherFile]`: the second part names
 * LEXICON_PATH and `lexicon doctor`, which only help when the path is the
 * lexicon's own (see `isLexiconFile`). An import file the user cannot read, or
 * an `export --out` folder they cannot write, was told to move the lexicon.
 */
type Hint = string | readonly [fix: string, lexicon: string, other: string];
const SYSTEM_ERROR_HINTS: Readonly<Record<string, Hint>> = {
  EACCES: ['permission denied: make that path readable and writable by you (chmod u+rw <file>)', ', or point LEXICON_PATH at a file you own; check with: lexicon doctor', ', then run the command again'],
  EPERM: ['the operating system refused the operation: make that path writable by you (chmod u+rw <file>)', ', or point LEXICON_PATH at a file you own; check with: lexicon doctor', ', or pass a path you own, then run the command again'],
  EROFS: ['that location is read-only: ', 'point LEXICON_PATH at a writable file (export LEXICON_PATH=~/.config/lexicon/lexicon.yaml), or remount it writable', 'pass a path on a writable volume (your home directory works), or remount it writable'],
  ENOSPC: 'the disk is full: free some space (df -h shows which volume), then run the command again; nothing was half-written',
  ENOENT: 'a file or directory in that path does not exist: check the spelling, create the folder first (mkdir -p <dir>), or run lexicon init if it is the lexicon itself',
  ENOTDIR: ['part of that path is a file where a directory is needed: fix the path', ', or point LEXICON_PATH at a file in a real directory', ' (ls -ld <dir> shows what is there), then run the command again'],
  EISDIR: ['that path is a directory where a file is needed: pass a file path', ', or point LEXICON_PATH at a file (not a folder)', ' (ls <file> lists what is in the folder)'],
  EEXIST: 'that file already exists: pass a different path, or remove it first (rm <file>) if you no longer need it',
  EBUSY: 'that file is in use by another program: close it (or wait for the other lexicon command to finish), then run the command again',
  EMFILE: 'too many open files: close other programs or raise the limit (ulimit -n 4096), then run the command again',
  ELOOP: ['that path is a symlink loop: remove the link (rm <link>)', ' or point LEXICON_PATH at a real file', ', or pass the path of the real file'],
  ENAMETOOLONG: ['that path is too long: use a shorter path', ', or point LEXICON_PATH at a file with a shorter name', ', then run the command again'],
  EADDRINUSE: 'that port is already taken: stop the other process (lsof -i :<port> finds it), or pick another with --port',
  ECONNREFUSED: 'nothing is listening there: start it first (for the local API: lexicon serve), or check the address and port',
  ENOTFOUND: 'the host name did not resolve: check your network connection and the address, then run the command again',
  ETIMEDOUT: 'the connection timed out: check your network connection, then run the command again',
};

const CREATE_REFUSED_HINT: Hint = [
  'permission denied creating a file in <dir>: make that folder writable by you (chmod u+w <dir>)',
  ', or point LEXICON_PATH at a file in a folder you own; check with: lexicon doctor',
  ', or pass a path in a folder you own, then run the command again',
];

function realOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * True when `file` is one of the lexicon's own files: the global lexicon, or
 * anything beside it (its lock and temp files, trust.json, the pending queue).
 * Those are the paths LEXICON_PATH moves. An error that names no path is taken
 * as one, as before. Folders are compared resolved: macOS reports a lock under
 * /private/var for a home under /var.
 */
function isLexiconFile(file: unknown): boolean {
  if (typeof file !== 'string' || !file) return true;
  if (path.basename(file).startsWith('lexicon.yaml')) return true;
  let folder: string;
  try {
    folder = path.dirname(globalLexiconPath());
  } catch {
    return true;
  }
  const rel = path.relative(realOr(folder), realOr(path.dirname(file)));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function pathExists(file: string): boolean {
  try {
    statSync(file);
    return true;
  } catch (err) {
    // Only a confirmed absence counts; EACCES on stat means it may well exist.
    return !isEnoent(err);
  }
}

/** True for a subprocess-start failure: `spawn xclip ENOENT` carries syscall `spawn xclip` (or `spawnSync`). */
export function isSpawnError(err: unknown): boolean {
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
    if (code === 'ETIMEDOUT') return `${bin} stopped answering and was cut off: run it yourself to see why it hangs, then run the command again`;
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
  const hint = (code === 'EACCES' || code === 'EPERM') && typeof file === 'string' && file && !pathExists(file)
    ? CREATE_REFUSED_HINT
    : SYSTEM_ERROR_HINTS[code];
  const template = typeof hint === 'string' ? hint : `${hint[0]}${isLexiconFile(file) ? hint[1] : hint[2]}`;
  return template.replace(/<file>|<link>|<dir>|<port>/g, (placeholder) => {
    if (placeholder === '<port>') return typeof port === 'number' ? String(port) : placeholder;
    if (typeof file !== 'string' || !file) return placeholder;
    const target = placeholder === '<dir>' ? path.dirname(file) : file;
    // Keep the placeholder if display sanitization would name a different file.
    const word = shellWord(target.startsWith('-') ? `./${target}` : target);
    return sanitizeForDisplayMax(word, Infinity) === word ? word : placeholder;
  });
}
