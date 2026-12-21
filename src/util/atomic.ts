/**
 * Atomic file writes and the cross-process lock that guards a read-modify-write
 * around them.
 *
 * `writeFileAtomic` writes a sibling temp file, then renames it over the
 * target. A reader either sees the old file or the new one, never a half
 * written one, and a crash mid-write leaves the original intact. Used for
 * every file this tool owns and rewrites in place (the lexicon YAML, the
 * trust registry, serve.json, the recorder state).
 *
 * A rename is atomic but a *sequence* of read, edit, write is not: five
 * writers share the lexicon (the MCP server, the UserPromptSubmit hook, the
 * serve API, the clipboard daemon and the menu bar app), and two of them
 * reading the same file before either writes means the second rename silently
 * drops whatever the first added. `withFileLock` is the mutual exclusion that
 * closes that window. It is deliberately a lock *file* rather than a library:
 * `open(2)` with `O_CREAT | O_EXCL` is one syscall, works between unrelated
 * processes, and needs no dependency.
 *
 * Lock ordering. More than one of these files is taken at a time: a lexicon
 * write re-pins `trust.json`, and removing a term drops its count from
 * `hits.json`. The rule is that the lexicon file's lock is always the outer
 * one and the sidecars (`hits.json`, `trust.json`, `serve.json`) are always
 * taken inside it, never the reverse. Two chains taking two paths in opposite
 * orders would wait on each other forever, so the in-process queue is bounded
 * by `queueTimeoutMs` and a mistake fails loudly instead of hanging.
 */
import { closeSync, fstatSync, openSync, promises as fs, readSync, unlinkSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import os from 'node:os';
import path from 'node:path';
import { errorCode, isEnoent } from './errors.js';
import { sleep } from './sleep.js';
import { canonicalPath, canonicalPathDeep } from './repo-path.js';

export interface AtomicWriteOptions {
  /**
   * Mode for the finished file. Set on the temp file at creation *and* with an
   * explicit chmod, because writeFile's `mode` only applies when it creates the
   * file; a leftover temp file from a crashed run would otherwise keep its
   * old, possibly looser, mode.
   *
   * Left out, an existing target keeps the mode it already has. Without that a
   * lexicon the user had chmod'd to 0600 came back 0644 on the next write,
   * because the temp file was created fresh under the umask and the rename
   * carried the looser mode across. It holds their names; widening it is not
   * ours to do. A target that does not exist yet is created under the umask.
   */
  mode?: number;
  /**
   * Copy the target's current bytes to `<target>.bak` before replacing it, so
   * the previous contents survive a write that turns out to be wrong. A target
   * that does not exist yet has nothing to back up and the option is a no-op.
   *
   * `<target>.bak` alone is one generation deep and the very next write
   * replaces it, which for the lexicon is seconds away: the prompt hook
   * records hit counts on every turn, so a write that turned out to be wrong
   * had its good copy destroyed before anyone could look. A second copy at
   * `<target>.1.bak` is therefore kept alongside it and refreshed only once it
   * is `BACKUP_ROTATE_MS` old, so the pair is "the write before this one" and
   * "the file as it stood at least fifteen minutes ago", and no amount of
   * ordinary churn can consume the second one.
   */
  backup?: boolean;
}

/** Suffix of the file `backup: true` keeps the previous contents in. */
export const BACKUP_SUFFIX = '.bak';

/**
 * Suffix of the older, rate-limited copy `backup: true` keeps beside `.bak`.
 *
 * `.1.bak` rather than `.bak.1` on purpose: every `.gitignore` that already
 * ignores `*.bak` (this repository's does, and so does whichever one a user
 * keeps a project lexicon in) keeps ignoring it, with nothing to add.
 */
export const OLDER_BACKUP_SUFFIX = '.1.bak';

/**
 * How old `<target>.1.bak` has to be before a write refreshes it.
 *
 * It sets how long you have to notice. Below it, no number of writes can
 * touch that copy; above it, the next write replaces it, so it is always
 * roughly this old on a file that is being written to. Fifteen minutes is
 * chosen against how the damage is actually found: a person sees a word has
 * gone, while the writes that were destroying the only copy were hit counters
 * arriving seconds apart from the prompt hook.
 */
export const BACKUP_ROTATE_MS = 15 * 60_000;

/** Suffix of the lock file `withFileLock` creates beside its target. */
export const LOCK_SUFFIX = '.lock';

/**
 * A suffix that makes one run's temp or claim file its own: this process's
 * pid, the time in base 36 and four random bytes (`<pid>-<ts36>-<8 hex>`).
 * The `<target>.<pid>.tmp` names above need only the pid; a caller that
 * renames or fills outside a lock (a `.part` download, a claimed stop
 * breadcrumb) takes the rest so a second run never reuses a file still open.
 */
export function uniqueSuffix(): string {
  return `${process.pid}-${Date.now().toString(36)}-${secureRandomBytes(4).toString('hex')}`;
}

/**
 * `n` bytes from the operating system's CSPRNG, the source this module's lock
 * tokens, backoff jitter and claim suffixes all draw on (crypto-safe, S2245).
 *
 * On POSIX it reads `/dev/urandom`, the kernel generator WebCrypto and
 * `node:crypto` are seeded from, directly. Either of those costs a fresh
 * process their own load on first use: `globalThis.crypto.getRandomValues`
 * pulls in WebCrypto with its key, util and stream internals, about 2 to 6 ms
 * of every corrected prompt the hook takes the hits lock for, against about
 * 0.1 ms for the read. Only a character device is trusted as the source;
 * anything else (Windows, a container without the node, a short read) falls
 * back to WebCrypto, so the guarantee never depends on the fast path.
 */
export function secureRandomBytes(n: number, devicePath = '/dev/urandom'): Buffer {
  if (process.platform !== 'win32') {
    let fd: number | undefined;
    try {
      fd = openSync(devicePath, 'r');
      if (fstatSync(fd).isCharacterDevice()) {
        const out = Buffer.alloc(n);
        if (readSync(fd, out, 0, n, null) === n) return out;
      }
    } catch {
      // unavailable: WebCrypto below
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(n)));
}

/** How long `withFileLock` waits for a held lock before giving up and throwing. */
export const DEFAULT_LOCK_TIMEOUT_MS = 10_000;

/**
 * How long a lock whose owner we cannot check may sit before it is treated as
 * abandoned. Every write this tool makes is milliseconds of local filesystem
 * work, so a lock older than this is debris, not contention.
 */
export const DEFAULT_LOCK_STALE_MS = 30_000;

/**
 * How long a call waits for its turn in this process's own queue for a lock
 * before failing loudly.
 *
 * Separate from `timeoutMs`, and much longer, because the two bound different
 * things. `timeoutMs` bounds contention with *other processes*, where the
 * right answer is to give up quickly and tell the user. The queue is this
 * process's own work: `installPack` legitimately holds a lexicon for a minute
 * on a large file, and anything queued behind it should wait. What the bound
 * is for is the one case waiting can never resolve: two chains taking two
 * of these files in opposite orders, each holding what the other needs. That
 * is a bug in this codebase, not contention, and it should surface as an
 * error someone can read rather than a process that never returns.
 */
export const DEFAULT_LOCK_QUEUE_TIMEOUT_MS = 300_000;

/**
 * The mode the finished file should have: the caller's, else the one the
 * target already carries, else undefined for "create under the umask".
 */
async function resolveMode(target: string, opts: AtomicWriteOptions): Promise<number | undefined> {
  if (opts.mode !== undefined) return opts.mode;
  try {
    return (await fs.stat(target)).mode & 0o7777;
  } catch {
    return undefined;
  }
}

/** `mkdir -p` the parent directory, then write `data` to `target` atomically. */
export async function writeFileAtomic(target: string, data: string, opts: AtomicWriteOptions = {}): Promise<void> {
  await fs.mkdir(path.dirname(path.resolve(target)), { recursive: true });
  // Write beside the real file, not the link: a lexicon path is often a symlink
  // (dotfiles repo, cloud folder), and renaming a temp over the link would
  // replace it with a regular file. A dangling link is left exactly as it is.
  const real = await canonicalPath(target);
  // The temp name always carries this process's pid. A shared `<target>.tmp`
  // means two writers that are in the critical section together (a lock that
  // was broken, or a file that had none) overwrite each other's half-written
  // temp, so the failure is a corrupt rename rather than only a lost update.
  const tmp = `${real}.${process.pid}.tmp`;
  const mode = await resolveMode(real, opts);
  try {
    // Inside the try: a temp write that fails partway (a full disk) left the
    // half-written `<target>.<pid>.tmp` beside the target.
    if (mode === undefined) {
      await fs.writeFile(tmp, data, 'utf8');
    } else {
      await fs.writeFile(tmp, data, { encoding: 'utf8', mode });
      await fs.chmod(tmp, mode);
    }
    if (opts.backup) await backupExisting(real);
    await renameReplacing(tmp, real);
  } catch (err) {
    // Never leave the temp file behind: callers assert on its absence, and a
    // stale one would keep its old mode.
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Keep the target's current bytes at `<target>.bak`, and at
 * `<target>.1.bak` when that one has aged out. Silent when there is nothing
 * to copy yet.
 *
 * Promoting `.bak` into `.1.bak` instead of taking a second copy would not
 * work, and it is worth saying why, because it is the obvious shape. The good
 * bytes are in `.bak` for exactly one write; a bad write pushes them there,
 * and the ordinary write after that overwrites them before any promotion gate
 * has had time to open. The copy that has to survive is the one nothing
 * routine is allowed to touch, so `.1.bak` is written from the target
 * directly and only when it is old enough.
 */
async function backupExisting(target: string): Promise<void> {
  const copied = await copyThroughTemp(target, `${target}${BACKUP_SUFFIX}`);
  if (!copied) return; // nothing on disk yet
  const older = `${target}${OLDER_BACKUP_SUFFIX}`;
  if (await isYoungerThan(older, BACKUP_ROTATE_MS)) return;
  await copyThroughTemp(target, older);
}

/**
 * Copy `from` to `to` through a temp file and a rename, so a reader never
 * finds a half-written backup. False when `from` does not exist.
 */
async function copyThroughTemp(from: string, to: string): Promise<boolean> {
  const tmp = `${to}.${process.pid}.tmp`;
  try {
    await fs.copyFile(from, tmp);
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
  try {
    await renameReplacing(tmp, to);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  return true;
}

/**
 * How long a rename over an existing file keeps retrying a Windows sharing
 * error before it gives up and reports it. The holders are other processes
 * reading the file for a few milliseconds (or a virus scanner looking at a
 * file that just appeared), so a second is generous.
 */
const WINDOWS_RENAME_RETRY_MS = 1_000;

/**
 * True for the errors Windows gives while another process briefly has a file
 * open, or while a file it just deleted is still on its way out: EPERM,
 * EACCES or EBUSY. On every other platform those codes mean what they say (a
 * permission problem), so they are never retried there.
 */
export function isTransientWindowsError(err: unknown, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return false;
  const code = errorCode(err);
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

/**
 * `rename(from, to)`, retrying for up to `WINDOWS_RENAME_RETRY_MS` while
 * Windows refuses to replace `to` because someone else has it open. Anything
 * else, and anything on another platform (unless `opts.platform` is `'win32'`),
 * fails at once.
 */
export async function renameReplacing(
  from: string,
  to: string,
  opts: { platform?: NodeJS.Platform } = {},
): Promise<void> {
  const deadline = Date.now() + WINDOWS_RENAME_RETRY_MS;
  let wait = 5;
  for (;;) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      if (!isTransientWindowsError(err, opts.platform) || Date.now() >= deadline) throw err;
    }
    await sleep(wait);
    wait = Math.min(wait * 2, 100);
  }
}

/** True when `file` exists and was written less than `ms` ago. A missing file is due a copy. */
async function isYoungerThan(file: string, ms: number): Promise<boolean> {
  try {
    return Date.now() - (await fs.stat(file)).mtimeMs < ms;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Cross-process lock
// ---------------------------------------------------------------------------

export interface FileLockOptions {
  /** Give up and throw after this long. Default `DEFAULT_LOCK_TIMEOUT_MS`. */
  timeoutMs?: number;
  /**
   * Treat a lock at least this old as abandoned, but only one we cannot
   * attribute to a live process on this host. Default `DEFAULT_LOCK_STALE_MS`.
   */
  staleMs?: number;
  /**
   * Give up waiting for this process's own turn after this long. Default
   * `DEFAULT_LOCK_QUEUE_TIMEOUT_MS`. See the constant for why it is separate
   * from `timeoutMs`.
   */
  queueTimeoutMs?: number;
}

/**
 * Thrown when a lock could not be taken within `timeoutMs`. The point of
 * throwing is that the alternative is worse: a writer that proceeds without
 * the lock is exactly the silent overwrite this module exists to prevent.
 */
export class FileLockError extends Error {
  readonly path: string;
  readonly lockPath: string;
  /**
   * True only when another live writer still held the lock at the timeout:
   * contention that a retry can get past. False for a lock that cannot be
   * created at all or an in-process ordering bug, which a retry repeats.
   */
  readonly held: boolean;
  /** What to do about it, as `actionableError` carries it (`nextStepOf`). */
  readonly nextStep?: string;

  constructor(target: string, lockPath: string, detail: string, opts: { held?: boolean; nextStep?: string } = {}) {
    super(`could not lock ${target} for writing: ${detail} (lock file: ${lockPath})`);
    this.name = 'FileLockError';
    this.path = target;
    this.lockPath = lockPath;
    this.held = opts.held ?? false;
    this.nextStep = opts.nextStep;
  }
}

/**
 * True for a `FileLockError`. Duck-typed by name rather than with `instanceof`
 * so it still holds across a mocked module or a second copy of the package,
 * the same way `isProjectTrustError` does.
 */
export function isFileLockError(err: unknown): boolean {
  return err instanceof Error && err.name === 'FileLockError';
}

/**
 * True for a `FileLockError` whose lock another writer still held at the
 * timeout (`held`), the one lock failure worth retrying. Duck-typed like
 * `isFileLockError`.
 */
export function isHeldLockError(err: unknown): boolean {
  return isFileLockError(err) && (err as { held?: unknown }).held === true;
}

interface LockOwner {
  pid: number;
  host: string;
  token: string;
  at: string;
}

/**
 * Lock paths this process currently owns, so a `process.exit` can clear them.
 * A Ctrl-C does not run exit handlers in Node when nothing listens for SIGINT,
 * and we deliberately do not install a SIGINT listener (that would suppress the
 * default termination for the whole program). The stale check below is what
 * actually covers Ctrl-C and hard crashes: the next writer sees a lock whose
 * pid is gone and breaks it immediately.
 */
const ownedLocks = new Set<string>();
let exitHookInstalled = false;

/**
 * One lock hold, for the re-entrancy below.
 *
 * `live` is what a hold lends and nothing more. The store propagates to
 * every async resource created inside `fn`, including work `fn` never
 * awaits: a deferred promise, a timer or a detached write scheduled under
 * the lock still runs after the hold ends, and a bare set of paths used to
 * answer it "held" forever. That task walked back in while another writer
 * owned the lock and its read-modify-write overwrote the writer's update.
 * The flag is cleared the moment the hold's `finally` runs, so work that
 * outlives its hold acquires through the queue like any other writer, while
 * work that fires inside the hold still shares it.
 */
interface HeldEntry {
  live: boolean;
}

/**
 * Lock paths held by the current async call chain. `writeLexiconFile` takes
 * the same lock the mutation around it already holds, so the lock has to be
 * re-entrant or every `addTerm` would deadlock against itself. The entry,
 * not the path, is what is borrowed: a stale entry (its hold released) is as
 * good as no entry.
 */
const heldLocks = new AsyncLocalStorage<ReadonlyMap<string, HeldEntry>>();

/** One in-flight chain per lock path: two async contexts in this process queue rather than race the file. */
const queues = new Map<string, Promise<unknown>>();

/**
 * Run `fn` with exclusive access to `target`, across processes.
 *
 * Nested calls for the same target reuse the lock the caller already holds.
 * Hold it for local filesystem work only: never across a network call, a
 * transcription or anything else whose duration is not ours to bound.
 */
export async function withFileLock<T>(
  target: string,
  fn: () => Promise<T>,
  opts: FileLockOptions = {},
): Promise<T> {
  // One physical lock identity for the path the atomic writer will replace:
  // the deep walk, so a target whose parents do not exist yet keeps the same
  // identity after mkdir and the first write, and a dangling file link keeps
  // its own filename rather than inventing its missing destination.
  const lockPath = `${await canonicalPathDeep(target)}${LOCK_SUFFIX}`;
  const held = heldLocks.getStore();
  if (held?.get(lockPath)?.live === true) return fn();

  const timeoutMs = opts.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = opts.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const queueTimeoutMs = opts.queueTimeoutMs ?? DEFAULT_LOCK_QUEUE_TIMEOUT_MS;

  const run = async (): Promise<T> => {
    const token = await acquire(lockPath, target, timeoutMs, staleMs);
    const stopHeartbeat = startHeartbeat(lockPath, token, staleMs);
    const entry: HeldEntry = { live: true };
    const next = new Map(held ?? []);
    next.set(lockPath, entry);
    try {
      return await heldLocks.run(next, fn);
    } finally {
      // Dead before the file lock goes: a task that escapes the hold must
      // not slip back in during the release awaits either.
      entry.live = false;
      stopHeartbeat();
      await release(lockPath, token);
    }
  };

  // Chain onto whatever this process is already doing with the file. The stored
  // tail must never reject, or the next waiter would inherit someone else's
  // failure instead of taking its turn.
  //
  // `started` is what makes giving up on the queue safe. It is set at the top
  // of our turn, and the bound only fires while it is still false, so we never
  // report failure to the caller while `fn` is running: JavaScript runs both
  // callbacks to completion, so there is no moment where one sees a value the
  // other is midway through writing.
  let started = false;
  let abandoned = false;
  const previous = queues.get(lockPath) ?? Promise.resolve();
  const turn = async (): Promise<T> => {
    if (abandoned) throw new FileLockError(target, lockPath, 'the caller stopped waiting for its turn', { nextStep: LOCK_ORDERING_NEXT_STEP });
    started = true;
    return run();
  };
  const mine = previous.then(turn, turn);
  const tail = mine.then(ignore, ignore);
  queues.set(lockPath, tail);
  try {
    return await new Promise<T>((resolve, reject) => {
      // Deliberately not unref'd. An unref'd timer lets a wedged process exit
      // 0 with nothing written and nothing said, which is the failure this
      // bound exists to replace.
      const timer = setTimeout(() => {
        if (started) return; // our turn came; `timeoutMs` governs from here
        abandoned = true;
        reject(
          new FileLockError(
            target,
            lockPath,
            `another operation in this process still held it after ${queueTimeoutMs}ms (a lock ordering bug, not contention)`,
            { nextStep: LOCK_ORDERING_NEXT_STEP },
          ),
        );
      }, queueTimeoutMs);
      mine.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err: unknown) => {
          clearTimeout(timer);
          reject(err as Error);
        },
      );
    });
  } finally {
    if (queues.get(lockPath) === tail) queues.delete(lockPath);
  }
}

function ignore(): void {
  /* the queue only orders turns; results and failures belong to the caller */
}

/**
 * The step for a `FileLockError` this process caused itself (the queue gave
 * up): a lock taken in the wrong order is a bug here, not something the user
 * did, and retrying is the only honest first move.
 */
const LOCK_ORDERING_NEXT_STEP =
  'run the command again; if it repeats it is a lexicon bug, not something you did, so include this message in a report (lexicon doctor output helps)';

/**
 * Keep the held lock's mtime current while `fn` runs.
 *
 * The age rule below is the only thing standing between an unattributable
 * lock and a wedged file, and it cannot tell a minute-long operation from
 * debris by the timestamp it was created with. A holder that keeps saying it
 * is there can: `installPack` rewriting a three thousand term lexicon holds
 * for around a minute, and its lock stays young the whole time.
 *
 * Unref'd, so it never keeps a process alive by itself, and it touches the
 * file only while the lock is still the one we took.
 */
function startHeartbeat(lockPath: string, token: string, staleMs: number): () => void {
  const every = Math.max(250, Math.min(Math.floor(staleMs / 3), 5_000));
  const timer = setInterval(() => {
    void (async () => {
      try {
        if (parseOwner(await fs.readFile(lockPath, 'utf8'))?.token !== token) return;
        const now = new Date();
        await fs.utimes(lockPath, now, now);
      } catch {
        // Gone or unreadable: `release` copes, and there is nothing to refresh.
      }
    })();
  }, every);
  // Optional call: a test environment that substitutes the global timers
  // (jsdom does) hands back a plain handle with no `unref`.
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * The nearest existing ancestor of `dir` (or `dir` itself) when it is not a
 * directory, else undefined: a missing path under a missing directory has
 * nothing in the way.
 */
export async function findBlockingFile(dir: string): Promise<string | undefined> {
  for (let p = dir; ; p = path.dirname(p)) {
    try {
      return (await fs.stat(p)).isDirectory() ? undefined : p;
    } catch {
      // missing (or unreadable): look further up
    }
    if (path.dirname(p) === p) return undefined;
  }
}

/**
 * The nearest ancestor of `dir` (or `dir` itself) that exists but is not a
 * directory: the file an ENOTDIR under `dir` is about. `dir` when none is found.
 */
export async function blockingFile(dir: string): Promise<string> {
  return (await findBlockingFile(dir)) ?? dir;
}

async function acquire(lockPath: string, target: string, timeoutMs: number, staleMs: number): Promise<string> {
  // The token only has to be unique so `release` can tell our lock file from
  // a third process's, and src/ keeps to crypto-safe randomness (S2245):
  // secureRandomBytes gives that without loading node:crypto or WebCrypto
  // into every prompt-hook or CLI process taking its first lock.
  const token = `${process.pid}-${Date.now().toString(36)}-${secureRandomBytes(8).toString('hex')}`;
  const payload = JSON.stringify({ pid: process.pid, host: os.hostname(), token, at: new Date().toISOString() });
  const deadline = Date.now() + timeoutMs;
  let wait = 4;
  for (;;) {
    // Windows answers the exclusive create with EPERM, not EEXIST, while the
    // previous holder's lock file is deleted but still open somewhere (a
    // waiter reading it to judge staleness, the holder's own release check).
    // That is the lock changing hands, so it is contention like EEXIST and
    // not a reason to crash; one of eight processes trusting projects at once
    // used to exit 1 on it. It is still thrown if it outlasts `timeoutMs`.
    let transient: unknown;
    // Outside the create's try: mkdir answers EEXIST when a file sits where a
    // directory on the path should be, and taken as contention that waited
    // the whole timeout and then blamed "another lexicon process".
    try {
      await fs.mkdir(path.dirname(lockPath), { recursive: true });
    } catch (err) {
      if (errorCode(err) === 'EEXIST' || errorCode(err) === 'ENOTDIR') {
        const blocker = await blockingFile(path.dirname(lockPath));
        throw new FileLockError(target, lockPath, `${blocker} is not a directory, so the lock cannot be created next to it`, {
          nextStep: `${blocker} is a file where a directory has to be; move it aside or remove it (or point the lexicon elsewhere with LEXICON_PATH=<file>), then run the command again`,
        });
      }
      throw err;
    }
    try {
      // O_CREAT | O_EXCL: the create either wins outright or fails with EEXIST.
      await fs.writeFile(lockPath, payload, { encoding: 'utf8', flag: 'wx' });
      rememberForCleanup(lockPath);
      return token;
    } catch (err) {
      if (isTransientWindowsError(err)) transient = err;
      else if (errorCode(err) !== 'EEXIST') throw err;
    }
    if (transient === undefined && (await breakIfStale(lockPath, staleMs))) continue;
    if (Date.now() >= deadline) {
      if (transient !== undefined) throw transient;
      throw new FileLockError(target, lockPath, `still held after ${timeoutMs}ms by ${await describeHolder(lockPath)}`, {
        held: true,
        nextStep:
          'run the same command again; the file is locked only while that writer finishes. If it keeps failing for the same pid, ' +
          'that process (usually the lexicon MCP server or prompt hook) may be wedged: quit it and retry',
      });
    }
    // Backoff with jitter so a dozen waiters do not retry in lockstep.
    await sleep(wait / 2 + (secureRandomBytes(4).readUInt32LE(0) % wait));
    wait = Math.min(wait * 2, 120);
  }
}

/**
 * Remove a lock whose owner is gone.
 *
 * A lock written by a live process on this host is never broken, however old
 * it is. This used to be what the comment said and not what the code did: the
 * code broke on age alone, and the only exemption was our own pid. That was
 * reachable in ordinary use. `installPack` takes one lock for the whole
 * install, which on a three thousand term lexicon is around a minute, and the
 * cap is five thousand; a `lexicon add` arriving half a minute in broke the
 * live lock, wrote, and reported success, and the install then renamed its own
 * copy over the top. Both exited 0 and the term was gone. Age cannot tell a
 * long operation from debris. Liveness can, so for a lock this host wrote,
 * liveness is the whole rule.
 *
 * One whose pid has exited is broken at once (this is the Ctrl-C and crash
 * path). One we cannot attribute at all (another host, an unreadable or
 * nonsensical payload) still only expires by age, because there is nothing
 * else to go on; a live holder refreshes the mtime as it works, so age means
 * what it says.
 *
 * The contents are re-read immediately before the unlink so we can only ever
 * delete the exact lock we judged, never one a third process took meanwhile.
 * Returns true when the caller should retry the create.
 */
async function breakIfStale(lockPath: string, staleMs: number): Promise<boolean> {
  let before: string;
  let mtimeMs: number;
  try {
    before = await fs.readFile(lockPath, 'utf8');
    mtimeMs = (await fs.stat(lockPath)).mtimeMs;
  } catch (err) {
    // Gone between the failed create and now: retry immediately.
    return isEnoent(err);
  }
  const owner = parseOwner(before);
  if (owner && owner.host === os.hostname()) {
    // Ours to judge: alive means held, whatever the clock says.
    if (pidAlive(owner.pid)) return false;
  } else if (Date.now() - mtimeMs < staleMs) {
    return false;
  }
  try {
    if ((await fs.readFile(lockPath, 'utf8')) !== before) return false;
    await fs.unlink(lockPath);
  } catch {
    return false;
  }
  return true;
}

/** Drop the lock, but only while it is still the one we took. */
async function release(lockPath: string, token: string): Promise<void> {
  ownedLocks.delete(lockPath);
  try {
    if (parseOwner(await fs.readFile(lockPath, 'utf8'))?.token !== token) return;
    await fs.unlink(lockPath);
  } catch {
    // Already gone (broken as stale, or the directory was removed): nothing owed.
  }
}

function rememberForCleanup(lockPath: string): void {
  ownedLocks.add(lockPath);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const held of ownedLocks) {
      try {
        unlinkSync(held);
      } catch {
        // Best effort: an unremoved lock expires on its own.
      }
    }
  });
}

async function describeHolder(lockPath: string): Promise<string> {
  try {
    const owner = parseOwner(await fs.readFile(lockPath, 'utf8'));
    if (owner) return `pid ${owner.pid} on ${owner.host} since ${owner.at}`;
  } catch {
    // Fall through to the vague answer.
  }
  return 'another lexicon process';
}

function parseOwner(text: string): LockOwner | undefined {
  try {
    const raw: unknown = JSON.parse(text);
    if (typeof raw !== 'object' || raw === null) return undefined;
    const { pid, host, token, at } = raw as Record<string, unknown>;
    if (typeof pid !== 'number' || typeof host !== 'string' || typeof token !== 'string') return undefined;
    // Liveness is now the whole rule for a lock this host wrote, so a payload
    // that names this host with a pid no process can have must not count as
    // attributable: `pidAlive` answers true for one, and the file would never
    // be unwedged. Unattributable means it expires by age, which is right.
    if (!Number.isInteger(pid) || pid <= 0) return undefined;
    return { pid, host, token, at: typeof at === 'string' ? at : 'an unknown time' };
  } catch {
    return undefined;
  }
}

/** Signal 0 probes for existence. EPERM means the process is there but not ours to signal. */
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errorCode(err) === 'EPERM';
  }
}
