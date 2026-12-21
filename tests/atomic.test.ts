/**
 * The write primitive and the cross-process lock under every file this tool
 * owns.
 *
 * These were the defects an audit executed against v0.5.3 with real
 * subprocesses, and every test here was watched failing against that code
 * before the fix went in. Each one says which defect it catches, because the
 * failures they cover all looked like success at the time: a term written and
 * gone, a lexicon that quietly went world-readable, a symlink replaced by a
 * regular file, a good copy destroyed by the next hit counter.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BACKUP_ROTATE_MS,
  BACKUP_SUFFIX,
  DEFAULT_LOCK_STALE_MS,
  LOCK_SUFFIX,
  OLDER_BACKUP_SUFFIX,
  blockingFile,
  findBlockingFile,
  isFileLockError,
  isTransientWindowsError,
  renameReplacing,
  secureRandomBytes,
  uniqueSuffix,
  withFileLock,
  writeFileAtomic,
} from '../src/util/atomic.js';

const dirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

async function scratch(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-atomic-'));
  dirs.push(dir);
  return dir;
}

/**
 * A real, live process on this host that is not us. `process.pid` would be
 * exempted by name; the rule under test is about someone else's live pid.
 */
function livePid(): number {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => undefined, 120000)'], { stdio: 'ignore' });
  children.push(child);
  return child.pid as number;
}

function lockPayload(pid: number, token = 'not-ours'): string {
  return JSON.stringify({ pid, host: os.hostname(), token, at: new Date().toISOString() });
}

/** Siblings of `target` that look like an abandoned temp file. */
async function leftoverTemps(target: string): Promise<string[]> {
  const base = path.basename(target);
  const entries = await fs.readdir(path.dirname(target));
  return entries.filter((e) => e.startsWith(base) && e.endsWith('.tmp')).sort();
}

describe('physical target aliases share one lock', () => {
  const opts = { timeoutMs: 150, queueTimeoutMs: 150 };

  async function held(target: string) {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = withFileLock(target, async () => { enter(); await gate; }, opts);
    await entered;
    return { first, release };
  }

  it('does not enter a file-symlink writer while the real target writer holds its lock', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'real.yaml');
    const alias = path.join(dir, 'linked.yaml');
    await fs.writeFile(target, 'before');
    await fs.symlink(target, alias);
    const first = await held(target);
    let entered = false;
    try {
      await expect(withFileLock(alias, async () => { entered = true; }, opts)).rejects.toMatchObject({ name: 'FileLockError', nextStep: expect.stringContaining('run the command again') });
      expect(entered).toBe(false);
    } finally { first.release(); await first.first; }
  });

  it('directory aliases already share the physical exclusive lock file', async () => {
    const dir = await scratch();
    const real = path.join(dir, 'real');
    const alias = path.join(dir, 'alias');
    await fs.mkdir(real);
    await fs.symlink(real, alias, 'junction');
    const target = path.join(real, 'lexicon.yaml');
    await fs.writeFile(target, 'before');
    const first = await held(target);
    try {
      await expect(withFileLock(path.join(alias, 'lexicon.yaml'), async () => 'entered', opts))
        .rejects.toMatchObject({ name: 'FileLockError' });
    } finally { first.release(); await first.first; }
  });

  it('reuses its held lock for a nested directory alias', async () => {
    const dir = await scratch();
    const real = path.join(dir, 'real');
    const alias = path.join(dir, 'alias');
    await fs.mkdir(real);
    await fs.symlink(real, alias, 'junction');
    await fs.writeFile(path.join(real, 'lexicon.yaml'), 'before');
    await expect(withFileLock(path.join(real, 'lexicon.yaml'),
      async () => withFileLock(path.join(alias, 'lexicon.yaml'), async () => 'nested', opts), opts)).resolves.toBe('nested');
  });

  it('keeps missing-parent lock identity stable after the target is created', async () => {
    const dir = await scratch();
    const real = path.join(dir, 'real');
    const alias = path.join(dir, 'alias');
    await fs.mkdir(real);
    await fs.symlink(real, alias, 'junction');
    const target = path.join(real, 'new', 'deep', 'lexicon.yaml');
    const other = path.join(alias, 'new', 'deep', 'lexicon.yaml');
    await expect(withFileLock(target, async () => {
      await writeFileAtomic(target, 'created');
      return withFileLock(other, async () => fs.readFile(other, 'utf8'), opts);
    }, opts)).resolves.toBe('created');
  });

  it('lets an unrelated project proceed while another lock is held', async () => {
    const dir = await scratch();
    const first = await held(path.join(dir, 'project-a.yaml'));
    try {
      await expect(withFileLock(path.join(dir, 'project-b.yaml'), async () => 'independent', opts)).resolves.toBe('independent');
    } finally { first.release(); await first.first; }
  });

  it('locks a dangling file link without creating its missing destination', async () => {
    const dir = await scratch();
    const destination = path.join(dir, 'unmounted', 'lexicon.yaml');
    const alias = path.join(dir, 'linked.yaml');
    await fs.symlink(destination, alias);
    await withFileLock(alias, async () => {
      await expect(fs.stat(`${alias}${LOCK_SUFFIX}`)).resolves.toBeDefined();
      await expect(fs.stat(path.dirname(destination))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.readlink(alias)).resolves.toBe(destination);
    }, opts);
    await expect(fs.stat(`${alias}${LOCK_SUFFIX}`)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readlink(alias)).resolves.toBe(destination);
  });
});

describe('a path that cannot hold a lock', () => {
  // Catches: mkdir's EEXIST (a file where a directory on the path should be)
  // was read as lock contention, so the call waited the whole timeout and
  // then said the lock was "still held ... by another lexicon process".
  it('fails at once naming the file in the way, not another process', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-lock-notdir-'));
    try {
      // The lock names the real path: Windows' os.tmpdir() can carry a short
      // (8.3) name such as RUNNER~1 that native realpath expands.
      const blocker = path.join(await fs.realpath(dir), 'blocker');
      await fs.writeFile(blocker, 'not a directory', 'utf8');
      let entered = false;
      const started = Date.now();
      const failure = withFileLock(path.join(blocker, 'lexicon.yaml'), async () => { entered = true; }, { timeoutMs: 5_000, queueTimeoutMs: 5_000 });
      await expect(failure).rejects.toMatchObject({ name: 'FileLockError', message: expect.stringContaining(`${blocker} is not a directory`), nextStep: expect.stringContaining(`${blocker} is a file where a directory has to be`) });
      await expect(failure).rejects.not.toMatchObject({ message: expect.stringContaining('still held') });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(entered).toBe(false);
      // Deeper too: the file is a parent of the lock's directory.
      await expect(withFileLock(path.join(blocker, 'sub', 'lexicon.yaml'), async () => undefined, { timeoutMs: 5_000, queueTimeoutMs: 5_000 }))
        .rejects.toMatchObject({ name: 'FileLockError', message: expect.stringContaining(`${blocker} is not a directory`), nextStep: expect.stringContaining('LEXICON_PATH') });
    } finally {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe('a lock held by a live process is never broken by age', () => {
  /**
   * Catches: the stale rule breaking on age alone. The doc comment promised
   * a lock written by a live process on this host is never broken however old
   * it is; the code broke at `staleMs` and exempted only our own pid.
   *
   * It became reachable when `installPack` went from seventy short locks to
   * one long one: measured at 62s on a three thousand term lexicon against a
   * 30s staleness rule and a five thousand term cap. End to end, a `lexicon
   * add` arriving half a minute into a `lexicon pack install` broke the live
   * lock, wrote, and reported success; the install then renamed its own copy
   * over the top. Both exited 0 and the term was gone.
   *
   * An mtime in the distant past stands in for the long hold, so the test
   * costs nothing in wall clock. The pid is a real child process, because
   * that is the whole of the rule being pinned.
   */
  it('refuses a lock whose owner is alive, however old the lock file is', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');
    const lockPath = `${target}${LOCK_SUFFIX}`;
    await fs.writeFile(target, 'version: 1\nterms: []\n');
    await fs.writeFile(lockPath, lockPayload(livePid()));
    // Far past any staleness rule this codebase uses.
    const ancient = new Date(Date.now() - DEFAULT_LOCK_STALE_MS * 20);
    await fs.utimes(lockPath, ancient, ancient);

    let caught: unknown;
    let entered = false;
    await withFileLock(
      target,
      async () => {
        entered = true;
      },
      { timeoutMs: 300, staleMs: 50 },
    ).catch((err: unknown) => {
      caught = err;
    });

    expect(entered).toBe(false);
    expect(isFileLockError(caught)).toBe(true);
    // And the live owner's lock is still there, not quietly removed.
    await expect(fs.readFile(lockPath, 'utf8')).resolves.toContain('not-ours');
  });

  /**
   * Catches: dropping the heartbeat. A lock this host cannot attribute (a
   * different hostname, an unreadable payload) has nothing but its age to go
   * on, so a holder that works for longer than `staleMs` has to keep saying
   * it is there. Without the refresh the mtime never moves.
   */
  it('refreshes its own lock file while a long operation runs', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');
    const lockPath = `${target}${LOCK_SUFFIX}`;

    const { before, after } = await withFileLock(
      target,
      async () => {
        // Backdate the initial mtime so the first heartbeat crosses even 1s
        // filesystem timestamp granularity and polling avoids fixed sleeps.
        const past = new Date(Date.now() - 10_000);
        await fs.utimes(lockPath, past, past);
        const first = (await fs.stat(lockPath)).mtimeMs;
        let refreshed = first;
        await vi.waitFor(
          async () => {
            refreshed = (await fs.stat(lockPath)).mtimeMs;
            expect(refreshed).toBeGreaterThan(first);
          },
          { timeout: 5_000, interval: 50 },
        );
        return { before: first, after: refreshed };
      },
      { staleMs: 900 },
    );

    expect(after).toBeGreaterThan(before);
  });

  /**
   * Catches: treating a payload that names this host but carries an
   * impossible pid as attributable. Liveness is now the whole rule for a
   * local lock, and `pidAlive` answers true for a pid no process can have, so
   * without this such a file would wedge the lexicon forever.
   */
  it('still expires a lock whose payload names no real process', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');
    const lockPath = `${target}${LOCK_SUFFIX}`;
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(lockPath, JSON.stringify({ pid: 0, host: os.hostname(), token: 'nonsense', at: 'then' }));
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lockPath, old, old);

    let entered = false;
    await withFileLock(
      target,
      async () => {
        entered = true;
      },
      { timeoutMs: 2_000, staleMs: 100 },
    );
    expect(entered).toBe(true);
  });
});

describe('the in-process queue is bounded', () => {
  /**
   * Catches: an unbounded wait for this process's own turn. `timeoutMs`
   * bounds acquisition only, so two chains taking two of these files in
   * opposite orders waited on each other with nothing to end it. Against the
   * unbounded code this test does not fail with a message, it hangs until
   * vitest kills it, which is the point: a lock ordering mistake should be
   * something someone can read.
   *
   * Nothing takes locks in opposite orders today (`util/atomic.ts` states the
   * order the codebase keeps), so this guards the next change rather than the
   * current one.
   */
  it('fails loudly instead of hanging when two chains take two locks in opposite orders', async () => {
    const dir = await scratch();
    const p = path.join(dir, 'p.yaml');
    const q = path.join(dir, 'q.yaml');
    const opts = { queueTimeoutMs: 1_000 };

    // Barriers, not sleeps. With a timed gap the deadlock only happens when
    // both chains reach the gap before either wakes, so on a loaded machine
    // one chain could take both locks and finish, and the test failed with
    // ['fulfilled', 'rejected']. Neither chain now reaches for its second lock
    // until the other holds its first, so the cycle is guaranteed and the
    // assertion can stay the strong one. Weakening it to "at least one
    // rejects" would have been wrong twice over: under enough load both chains
    // can run to completion in series, and the property worth pinning is that
    // a cycle is reported rather than waited on.
    let aHasP!: () => void;
    let bHasQ!: () => void;
    const aHoldsP = new Promise<void>((resolve) => {
      aHasP = resolve;
    });
    const bHoldsQ = new Promise<void>((resolve) => {
      bHasQ = resolve;
    });

    const a = withFileLock(p, async () => {
      aHasP();
      await bHoldsQ;
      return withFileLock(q, async () => 'a', opts);
    }, opts);
    const b = withFileLock(q, async () => {
      bHasQ();
      await aHoldsP;
      return withFileLock(p, async () => 'b', opts);
    }, opts);

    const settled = await Promise.allSettled([a, b]);

    // At least one rejects, not both, and CI is what taught me that. When one
    // chain hits the bound it unwinds and releases its first lock, which is
    // exactly what lets the other chain finish, so ['rejected', 'fulfilled']
    // is the cycle being broken and the survivor completing. That is a better
    // outcome than both failing and the test should not call it a bug.
    //
    // The barriers above are what make "at least one" a guarantee rather than
    // a hope: neither chain reaches for its second lock until the other holds
    // its first, so the cycle always forms and somebody always waits.
    const rejected = settled.filter((outcome) => outcome.status === 'rejected');
    expect(rejected.length).toBeGreaterThanOrEqual(1);
    for (const outcome of rejected) {
      expect(isFileLockError((outcome as PromiseRejectedResult).reason)).toBe(true);
      // An ordering bug is not something the user did: the step says to retry
      // and to report it, not to fix a file.
      expect((outcome as PromiseRejectedResult).reason).toMatchObject({ nextStep: expect.stringContaining('lexicon bug, not something you did') });
    }
  });

  it('still lets a queued caller through when the holder finishes', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');
    const order: string[] = [];
    let holderEntered!: () => void;
    const holderIsInside = new Promise<void>((resolve) => {
      holderEntered = resolve;
    });
    const first = withFileLock(target, async () => {
      holderEntered();
      await new Promise((resolve) => setTimeout(resolve, 80));
      order.push('first');
    });
    // Physical-path resolution is asynchronous, so submission order does not
    // prove acquisition order. Establish the holder before adding its waiter.
    await holderIsInside;
    await Promise.all([
      first,
      withFileLock(target, async () => {
        order.push('second');
      }),
    ]);
    expect(order).toEqual(['first', 'second']);
  });
});

describe('work that outlives its hold cannot borrow the lock', () => {
  /**
   * Catches: re-entrancy stored as a bare set of held lock paths. The
   * `AsyncLocalStorage` store propagates to every async resource created
   * inside `fn`, not only the ones `fn` awaits: a deferred continuation, a
   * timer or a detached write scheduled under the lock still found the path
   * marked held after the hold ended, skipped the queue and the file lock
   * entirely, and ran its read-modify-write while another writer owned the
   * lock. The counter repro below lost an increment on a real file. The
   * entry a hold lends now dies in the hold's `finally`, so escaped work
   * acquires through the queue like any other writer, while work that fires
   * inside the hold still shares it.
   */
  // Generous timeouts for cases where the escaped task is expected to wait out
  // a live holder and then acquire cleanly; tight timeout only for the case
  // that asserts rejection while another live process holds the lock.
  const opts = { timeoutMs: 5_000, queueTimeoutMs: 5_000 };
  const rejectOpts = { timeoutMs: 300, queueTimeoutMs: 300 };

  // Each acquisition writes a distinct record. A stale borrower either sees
  // the intervening writer's record or finds the lock already gone, regardless
  // of how long path resolution takes.
  const readLock = (target: string) => fs.readFile(`${target}${LOCK_SUFFIX}`, 'utf8');

  /**
   * Attach `task` to a gate inside a `withFileLock` on `target`, then return
   * after the hold has been released. `fire` opens the gate later; the
   * continuation was bound under the hold's async context, which is exactly
   * how a deferred write scheduled under the lock escapes it.
   */
  async function escapedTask<T>(target: string, task: () => Promise<T>): Promise<{ fire: () => void; result: Promise<T> }> {
    let fire!: () => void;
    let result!: Promise<T>;
    await withFileLock(target, async () => {
      result = new Promise<void>((resolve) => {
        fire = resolve;
      }).then(task);
    });
    return { fire, result };
  }

  /**
   * A writer that genuinely holds `target`'s lock, gated open so the test
   * controls when it leaves. `work` runs inside the hold after the gate.
   */
  function gatedHold(target: string, work?: () => Promise<void>) {
    let release!: () => void;
    let done!: Promise<void>;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const entered = new Promise<string>((resolve, reject) => {
      done = withFileLock(target, async () => {
        resolve(await readLock(target));
        await gate;
        await work?.();
      }, opts);
      void done.catch(reject);
    });
    return { done, entered, release };
  }

  it('a continuation attached inside the hold queues behind the next writer instead of walking in', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');
    await fs.writeFile(target, 'x');

    const escaped = await escapedTask(target, () =>
      withFileLock(target, () => readLock(target), opts),
    );
    const second = gatedHold(target);
    const secondLock = await second.entered;

    escaped.fire();
    second.release();

    const [escapedLock] = await Promise.all([escaped.result, second.done]);
    expect(escapedLock === secondLock, 'escaped task must acquire its own lock').toBe(false);
  });

  it('the real-file repro: a delayed read-modify-write cannot overwrite the writer that followed its hold', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'counter.txt');
    await fs.writeFile(target, '0');

    // The escaped task writes last even if it reads while the writer is
    // still inside its hold. Check the lock as well as the final count so
    // a favorable read order cannot hide a stale borrow.
    let writer!: ReturnType<typeof gatedHold>;
    const escaped = await escapedTask(target, () =>
      withFileLock(
        target,
        async () => {
          const lock = await readLock(target);
          const n = Number(await fs.readFile(target, 'utf8'));
          await writer.done;
          await writeFileAtomic(target, String(n + 1));
          return lock;
        },
        opts,
      ),
    );

    // The next writer takes the lock for real and increments inside it.
    writer = gatedHold(target, async () => {
      const n = Number(await fs.readFile(target, 'utf8'));
      await writeFileAtomic(target, String(n + 1));
    });
    const writerLock = await writer.entered;
    escaped.fire();
    writer.release();
    const [escapedLock] = await Promise.all([escaped.result, writer.done]);

    expect(escapedLock === writerLock, 'escaped writer must acquire its own lock').toBe(false);
    expect(await fs.readFile(target, 'utf8')).toBe('2');
  });

  it('a timer scheduled under the hold cannot run inside the next hold', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');
    await fs.writeFile(target, 'x');

    let timerFired!: () => void;
    const fired = new Promise<void>((r) => {
      timerFired = r;
    });
    let mayAttempt!: () => void;
    const attemptable = new Promise<void>((r) => {
      mayAttempt = r;
    });
    let task!: Promise<string>;
    await withFileLock(target, async () => {
      setTimeout(() => {
        timerFired();
        // Wait for the next writer to be inside before attempting entry, so
        // the attempt lands during its hold even if the timer won the race
        // to fire.
        task = attemptable.then(() => withFileLock(target, () => readLock(target), opts));
      }, 0);
    });

    const second = gatedHold(target);
    const secondLock = await second.entered;
    await fired;
    mayAttempt();
    second.release();

    const [timerLock] = await Promise.all([task, second.done]);
    expect(timerLock === secondLock, 'timer task must acquire its own lock').toBe(false);
  });

  it('still shares the hold with calls nested inside it', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');
    await fs.writeFile(target, 'x');
    // Bounded nested timeouts: losing re-entrancy here does not hang, it queues
    // the nested call behind its own hold and fails as a lock-ordering bug.
    // The outer acquisition uses normal timeouts so slow disk I/O never flakes it.
    const tight = { timeoutMs: 500, queueTimeoutMs: 500 };
    await expect(withFileLock(target, () => withFileLock(target, async () => 'nested', tight))).resolves.toBe('nested');
  });

  it('still lets work that fires inside the hold borrow it', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');
    await fs.writeFile(target, 'x');

    let outerHolds = false;
    let fire!: () => void;
    let task!: Promise<string>;
    let inside!: () => void;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const entered = new Promise<void>((r) => {
      inside = r;
    });
    const outer = withFileLock(target, async () => {
      outerHolds = true;
      try {
        task = new Promise<void>((r) => {
          fire = r;
        }).then(() => withFileLock(target, async () => 'borrowed', opts));
        inside();
        await gate;
      } finally {
        outerHolds = false;
      }
    });
    await entered;
    fire();
    // It resolves inside the hold: the entry is alive, so the borrow is the
    // same one a nested call has always had.
    await expect(task).resolves.toBe('borrowed');
    expect(outerHolds).toBe(true);
    release();
    await outer;
  });

  it('two tasks that escaped the same hold take real turns and both increments land', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'counter.txt');
    await fs.writeFile(target, '0');

    const inc = () =>
      withFileLock(
        target,
        async () => {
          const lock = await readLock(target);
          const n = Number(await fs.readFile(target, 'utf8'));
          await writeFileAtomic(target, String(n + 1));
          return lock;
        },
        opts,
      );

    let fire!: () => void;
    let first!: Promise<string>;
    let second!: Promise<string>;
    await withFileLock(target, async () => {
      const gate = new Promise<void>((r) => {
        fire = r;
      });
      first = gate.then(inc);
      second = gate.then(inc);
    });

    fire();
    const [firstLock, secondLock] = await Promise.all([first, second]);
    expect(firstLock === secondLock, 'each escaped writer must acquire its own lock').toBe(false);
    expect(await fs.readFile(target, 'utf8')).toBe('2');
  });

  it('a delayed task cannot walk in while another process holds the lock', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');
    await fs.writeFile(target, 'x');
    const lockPath = `${target}${LOCK_SUFFIX}`;

    const escaped = await escapedTask(target, () => withFileLock(target, async () => 'entered', rejectOpts));

    // A live process that is not us owns the lock now: the one holder the
    // stale check may never break.
    await fs.writeFile(lockPath, lockPayload(livePid()));
    escaped.fire();

    await expect(escaped.result).rejects.toMatchObject({ name: 'FileLockError', held: true, nextStep: expect.stringContaining('run the same command again') });
    await expect(fs.readFile(lockPath, 'utf8')).resolves.toContain('not-ours');
  });
});

describe('writeFileAtomic creates a file', () => {
  it('surfaces a failure to create a missing parent without leaving a target', async () => {
    const dir = await scratch();
    const parent = path.join(dir, 'missing');
    const target = path.join(parent, 'lexicon.yaml');
    const failure = Object.assign(new Error('parent creation denied'), { code: 'EACCES' });
    const mkdir = vi.spyOn(fs, 'mkdir').mockRejectedValueOnce(failure);
    try {
      await expect(writeFileAtomic(target, 'contents')).rejects.toBe(failure);
    } finally {
      mkdir.mockRestore();
    }
    await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(parent)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('writes and replaces a file whose name contains spaces', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'my lexicon file.yaml');

    await writeFileAtomic(target, 'first contents\n');
    expect(await fs.readFile(target, 'utf8')).toBe('first contents\n');

    await writeFileAtomic(target, 'replacement contents\n');
    expect(await fs.readFile(target, 'utf8')).toBe('replacement contents\n');
    expect(await leftoverTemps(target)).toEqual([]);
  });

  it('preserves Unicode content and leaves no temporary file', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');
    const content = 'Café\n日本語\n👩🏽‍💻\ne\u0301\n';

    await writeFileAtomic(target, content);

    expect(await fs.readFile(target, 'utf8')).toBe(content);
    expect(await leftoverTemps(target)).toEqual([]);
  });
});

describe('writeFileAtomic keeps the file it is replacing', () => {
  it('preserves the original file when its replacement fails', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');
    const original = Buffer.from('version: 1\r\n# Café 日本語\r\nterms: []\r\n');
    await fs.writeFile(target, original);
    // EIO is not retried on Windows, so this exercises the same failure on every platform.
    const failure = errno('EIO', 'rename', target);
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(failure);
    try {
      await expect(writeFileAtomic(target, 'replacement contents\n')).rejects.toBe(failure);
    } finally {
      rename.mockRestore();
    }

    expect(await fs.readFile(target)).toEqual(original);
    expect(await leftoverTemps(target)).toEqual([]);
  });

  it('replaces an existing file with exact Unicode content without leaving a temp file', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');
    const content = '日本語 café e\u0301 🧑🏽‍💻\n';
    await fs.writeFile(target, 'old content that should be replaced\n');

    await writeFileAtomic(target, content);

    expect(await fs.readFile(target, 'utf8')).toBe(content);
    expect(await leftoverTemps(target)).toEqual([]);
  });

  /**
   * Catches: calling `writeFileAtomic` with no mode and letting the rename
   * carry a fresh temp file's `0666 & ~umask` onto the target. A lexicon the
   * user had chmod'd to 0600 came back 0644 on the next write, and it holds
   * their names. `serve.json` passes an explicit mode and was always right,
   * which is what made this one easy to miss.
   */
  /*
   * POSIX modes only. Windows has no permission bits for Node to preserve:
   * `fs.stat` reports 0666 for any writable file whatever was asked for, so
   * these two assert something the platform cannot express. Skipped rather
   * than loosened, because a weaker assertion on every platform would stop
   * catching the defect these exist for, which is a lexicon the user chmod'd
   * to 0600 being widened to 0644 by the next write.
   */
  it.skipIf(process.platform === 'win32')('leaves an existing file the mode it already had', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');
    await fs.writeFile(target, 'one\n');
    await fs.chmod(target, 0o600);

    await writeFileAtomic(target, 'two\n');

    expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
    expect(await fs.readFile(target, 'utf8')).toBe('two\n');
  });

  it.skipIf(process.platform === 'win32')('still honours an explicit mode', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'serve.json');
    await fs.writeFile(target, '{}');
    await fs.chmod(target, 0o644);

    await writeFileAtomic(target, '{"token":"x"}', { mode: 0o600 });

    expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
  });

  /**
   * Catches: writing beside the symlink rather than through it. Reads follow
   * the link, so the first write severed it and the real file never saw the
   * term again with nothing looking broken. A dotfiles repository or a
   * cloud-synced folder is the documented way to carry a lexicon between
   * machines, which is exactly this shape.
   */
  it('writes through a symlinked path and leaves the link a link', async () => {
    const dir = await scratch();
    const real = path.join(dir, 'real', 'lexicon.yaml');
    await fs.mkdir(path.dirname(real), { recursive: true });
    await fs.writeFile(real, 'before\n');
    const link = path.join(dir, 'lexicon.yaml');
    await fs.symlink(real, link);

    await writeFileAtomic(link, 'after\n');

    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(real, 'utf8')).toBe('after\n');
    // The backup belongs beside the real file, not beside the link.
    await expect(fs.stat(`${link}${BACKUP_SUFFIX}`)).rejects.toThrow();
  });

  /**
   * Catches: the shared `<target>.tmp` name. Two writers inside the critical
   * section together (a lock that was broken, or a file that had none) wrote
   * the same temp path, so the failure could be a corrupt rename rather than
   * only a lost update. A directory sitting on the old name is the
   * deterministic way to say the name is no longer used.
   */
  it('does not write to the temp name two writers would share', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');
    await fs.mkdir(`${target}.tmp`, { recursive: true });

    await writeFileAtomic(target, 'written\n');

    expect(await fs.readFile(target, 'utf8')).toBe('written\n');
    expect(await leftoverTemps(target)).toEqual(['lexicon.yaml.tmp']); // the directory we planted
  });

  it('cleans its own temp file up when the write fails', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'sub', 'lexicon.yaml');
    await fs.mkdir(path.dirname(target), { recursive: true });
    // A directory where the file should go: the rename is what fails, after
    // the temp exists.
    await fs.mkdir(target, { recursive: true });

    await expect(writeFileAtomic(target, 'x')).rejects.toThrow();
    expect(await leftoverTemps(target)).toEqual([]);
  });
});

describe('backup: true survives the writes that come after it', () => {
  /**
   * Catches: a backup one generation deep. `.bak` is replaced by the very
   * next write, and for the lexicon the next write is a hit counter from the
   * prompt hook seconds later, so the copy that mattered was gone before
   * anyone could look at it. The older copy is written from the target
   * directly and only once it has aged out, so ordinary churn cannot reach
   * it.
   */
  it('keeps a copy from before the damage after twenty more writes', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');

    await writeFileAtomic(target, 'good\n', { backup: true });
    await writeFileAtomic(target, 'still good\n', { backup: true });
    await writeFileAtomic(target, 'WIPED\n', { backup: true });
    for (let i = 0; i < 20; i++) await writeFileAtomic(target, `hit ${i}\n`, { backup: true });

    // The recent copy is the write before this one, as it has always been.
    expect(await fs.readFile(`${target}${BACKUP_SUFFIX}`, 'utf8')).toBe('hit 18\n');
    // And a good file from before the damage is still there.
    expect(await fs.readFile(`${target}${OLDER_BACKUP_SUFFIX}`, 'utf8')).toBe('good\n');
  });

  it('refreshes the older copy once it has aged out', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');
    const older = `${target}${OLDER_BACKUP_SUFFIX}`;

    await writeFileAtomic(target, 'one\n', { backup: true });
    await writeFileAtomic(target, 'two\n', { backup: true });
    expect(await fs.readFile(older, 'utf8')).toBe('one\n');

    const aged = new Date(Date.now() - BACKUP_ROTATE_MS - 1_000);
    await fs.utimes(older, aged, aged);
    await writeFileAtomic(target, 'three\n', { backup: true });

    expect(await fs.readFile(older, 'utf8')).toBe('two\n');
  });

  it('has nothing to back up on the first write', async () => {
    const dir = await scratch();
    const target = path.join(dir, 'lexicon.yaml');
    await writeFileAtomic(target, 'first\n', { backup: true });
    await expect(fs.stat(`${target}${BACKUP_SUFFIX}`)).rejects.toThrow();
    await expect(fs.stat(`${target}${OLDER_BACKUP_SUFFIX}`)).rejects.toThrow();
    expect(await leftoverTemps(target)).toEqual([]);
  });
});

/** Run `fn` as though on `platform`, restoring the real value afterwards. */
async function asPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T>): Promise<T> {
  const real = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  Object.defineProperty(process, 'platform', { ...real, value: platform });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', real);
  }
}

function errno(code: string, syscall: string, file: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: operation not permitted, ${syscall} '${file}'`), { code, syscall, path: file });
}

describe('Windows sharing errors are contention, not failure', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Catches: `acquire` treating anything but EEXIST as fatal. On Windows the
   * exclusive create of a lock file that the previous holder has just
   * deleted, while a waiter still has it open to judge staleness, fails with
   * EPERM. That is the lock changing hands; CI saw one of eight concurrent
   * `trustProject` processes (and one of the concurrent `addTerm` children)
   * exit 1 on it.
   */
  it('retries the lock create after EPERM on win32', async () => {
    const target = path.join(await scratch(), 'trust.json');
    const real = fs.writeFile.bind(fs);
    let refused = 0;
    vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, opts) => {
      const flag = typeof opts === 'object' && opts !== null ? (opts as { flag?: unknown }).flag : undefined;
      if (flag === 'wx' && refused < 2) {
        refused++;
        throw errno('EPERM', 'open', String(file));
      }
      return real(file, data, opts);
    });
    const value = await asPlatform('win32', () => withFileLock(target, async () => 'ran'));
    expect(value).toBe('ran');
    expect(refused).toBe(2);
    await expect(fs.stat(`${target}${LOCK_SUFFIX}`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('still throws an EPERM on the lock create at once on other platforms', async () => {
    const target = path.join(await scratch(), 'trust.json');
    vi.spyOn(fs, 'writeFile').mockRejectedValue(errno('EPERM', 'open', `${target}${LOCK_SUFFIX}`));
    const started = Date.now();
    await expect(asPlatform('linux', () => withFileLock(target, async () => 'ran'))).rejects.toMatchObject({
      code: 'EPERM',
    });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('gives up on a Windows sharing error that outlasts the lock timeout, with the real error', async () => {
    const target = path.join(await scratch(), 'trust.json');
    vi.spyOn(fs, 'writeFile').mockRejectedValue(errno('EBUSY', 'open', `${target}${LOCK_SUFFIX}`));
    await expect(
      asPlatform('win32', () => withFileLock(target, async () => 'ran', { timeoutMs: 100 })),
    ).rejects.toMatchObject({ code: 'EBUSY' });
  });

  /**
   * Catches: a rename over a file another process is reading. Windows refuses
   * to replace a file that is open without delete sharing (a virus scanner,
   * an editor), with EPERM or EACCES, for as long as it is open.
   */
  it('retries the rename over the target after EPERM on win32', async () => {
    const target = path.join(await scratch(), 'trust.json');
    await fs.writeFile(target, 'old');
    const real = fs.rename.bind(fs);
    let refused = 0;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (refused < 2) {
        refused++;
        throw errno(refused === 1 ? 'EPERM' : 'EACCES', 'rename', String(to));
      }
      return real(from, to);
    });
    await asPlatform('win32', () => writeFileAtomic(target, 'new'));
    expect(refused).toBe(2);
    expect(await fs.readFile(target, 'utf8')).toBe('new');
    expect(await leftoverTemps(target)).toEqual([]);
  });

  it('only counts EPERM, EACCES and EBUSY, and only on win32', () => {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      expect(isTransientWindowsError({ code }, 'win32')).toBe(true);
      expect(isTransientWindowsError({ code }, 'linux')).toBe(false);
      expect(isTransientWindowsError({ code }, 'darwin')).toBe(false);
    }
    expect(isTransientWindowsError({ code: 'ENOENT' }, 'win32')).toBe(false);
    expect(isTransientWindowsError(undefined, 'win32')).toBe(false);
  });

  it('findBlockingFile reports a non-directory ancestor and undefined otherwise', async () => {
    const dir = await scratch();
    const blocker = path.join(dir, 'blocker');
    await fs.writeFile(blocker, 'x');
    expect(await findBlockingFile(path.join(blocker, 'sub', 'dir'))).toBe(blocker);
    expect(await blockingFile(path.join(blocker, 'sub', 'dir'))).toBe(blocker);
    expect(await findBlockingFile(path.join(dir, 'missing', 'dir'))).toBeUndefined();
  });

  it('renameReplacing honors an explicit platform override for transient retries', async () => {
    const dir = await scratch();
    const from = path.join(dir, 'from');
    const to = path.join(dir, 'to');
    await fs.writeFile(from, 'payload');
    const real = fs.rename.bind(fs);
    let refused = 0;
    vi.spyOn(fs, 'rename').mockImplementation(async (a, b) => {
      if (refused < 1) {
        refused++;
        throw errno('EPERM', 'rename', String(b));
      }
      return real(a, b);
    });
    await renameReplacing(from, to, { platform: 'win32' });
    expect(refused).toBe(1);
    expect(await fs.readFile(to, 'utf8')).toBe('payload');
  });
});

describe('secureRandomBytes draws on the OS generator without loading WebCrypto', () => {
  const posix = process.platform !== 'win32';

  it('returns the bytes asked for, different on every call', () => {
    const a = secureRandomBytes(16);
    const b = secureRandomBytes(16);
    expect(a).toHaveLength(16);
    expect(b).toHaveLength(16);
    expect(a.equals(b)).toBe(false);
    expect(uniqueSuffix()).toMatch(/^\d+-[0-9a-z]+-[0-9a-f]{8}$/);
  });

  it.runIf(posix)('reads /dev/urandom on POSIX and never touches WebCrypto', () => {
    const spy = vi.spyOn(globalThis.crypto, 'getRandomValues');
    try {
      expect(secureRandomBytes(8)).toHaveLength(8);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('falls back to WebCrypto when the device is missing', async () => {
    const spy = vi.spyOn(globalThis.crypto, 'getRandomValues');
    try {
      const out = secureRandomBytes(8, path.join(await scratch(), 'no-such-device'));
      expect(out).toHaveLength(8);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('never takes its bytes from a regular file standing in for the device', async () => {
    // A planted file of known bytes must not become the lock token's source.
    const fake = path.join(await scratch(), 'urandom');
    await fs.writeFile(fake, Buffer.alloc(64, 0x41));
    const spy = vi.spyOn(globalThis.crypto, 'getRandomValues');
    try {
      const out = secureRandomBytes(8, fake);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(out.equals(Buffer.alloc(8, 0x41))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});
