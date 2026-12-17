/**
 * Who may break whose lock, and what a failure says about it. Real files and
 * real processes in temp directories; waits are bounded by short timeouts.
 */
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCK_SUFFIX, blockingFile, isFileLockError, isHeldLockError, withFileLock } from '../src/util/atomic.js';
import type { FileLockError } from '../src/util/atomic.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

async function scratch(): Promise<{ target: string; lockPath: string }> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-lockown-')));
  dirs.push(dir);
  const target = path.join(dir, 'lexicon.yaml');
  return { target, lockPath: `${target}${LOCK_SUFFIX}` };
}

async function age(file: string, ms: number): Promise<void> {
  const when = new Date(Date.now() - ms);
  await fs.utimes(file, when, when);
}

/** A pid that belonged to a process on this host and is gone. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const pid = child.pid as number;
  await new Promise((resolve) => child.once('exit', resolve));
  return pid;
}

const owner = (fields: Record<string, unknown>): string => JSON.stringify({ token: 't', at: 'then', ...fields });

describe('breaking a lock someone else left behind', () => {
  it('takes over at once a lock whose same-host owner has died, however young the file is', async () => {
    const { target, lockPath } = await scratch();
    await fs.writeFile(lockPath, owner({ pid: await deadPid(), host: os.hostname() }));
    let entered = false;
    await withFileLock(target, async () => { entered = true; }, { timeoutMs: 1_000, staleMs: 60_000 });
    expect(entered).toBe(true);
    // And it released its own lock on the way out.
    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('trusts a young lock from another host: waits, then fails with a retryable error naming the holder', async () => {
    const { target, lockPath } = await scratch();
    await fs.writeFile(lockPath, owner({ pid: 4242, host: 'some-other-host', at: '2026-01-01T00:00:00Z' }));
    let entered = false;
    const err = (await withFileLock(target, async () => { entered = true; }, { timeoutMs: 250, staleMs: 60_000 }).catch((e: unknown) => e)) as FileLockError;
    expect(entered).toBe(false);
    expect(isFileLockError(err)).toBe(true);
    expect(isHeldLockError(err)).toBe(true);
    expect(err.message).toContain('pid 4242 on some-other-host');
    // The other host's lock is untouched.
    await expect(fs.readFile(lockPath, 'utf8')).resolves.toContain('some-other-host');
  });

  it('breaks a lock from another host once it is older than staleMs', async () => {
    const { target, lockPath } = await scratch();
    await fs.writeFile(lockPath, owner({ pid: 4242, host: 'some-other-host' }));
    await age(lockPath, 10 * 60_000);
    let entered = false;
    await withFileLock(target, async () => { entered = true; }, { timeoutMs: 1_000, staleMs: 1_000 });
    expect(entered).toBe(true);
  });

  it('treats an unreadable owner payload like a foreign one: young is held, old is broken', async () => {
    const { target, lockPath } = await scratch();
    await fs.writeFile(lockPath, 'not json');
    await expect(withFileLock(target, async () => undefined, { timeoutMs: 200, staleMs: 60_000 })).rejects.toMatchObject({ name: 'FileLockError', held: true });
    await age(lockPath, 10 * 60_000);
    await expect(withFileLock(target, async () => 'ran', { timeoutMs: 1_000, staleMs: 1_000 })).resolves.toBe('ran');
  });
});

describe('releasing a lock', () => {
  it('leaves a lock alone that another writer put there while we held ours', async () => {
    const { target, lockPath } = await scratch();
    await withFileLock(target, async () => {
      // Simulates our lock having been judged stale and replaced by someone else.
      await fs.writeFile(lockPath, owner({ pid: process.pid, host: os.hostname(), token: 'someone-else' }));
    });
    await expect(fs.readFile(lockPath, 'utf8')).resolves.toContain('someone-else');
  });

  it('releases the lock when the work throws, and the next caller gets in', async () => {
    const { target, lockPath } = await scratch();
    await expect(withFileLock(target, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(withFileLock(target, async () => 'next', { timeoutMs: 500 })).resolves.toBe('next');
  });
});

describe('error classification', () => {
  it('only a lock another writer held is retryable', () => {
    expect(isHeldLockError(new Error('x'))).toBe(false);
    expect(isHeldLockError('FileLockError')).toBe(false);
    expect(isFileLockError(undefined)).toBe(false);
  });

  it('a lock that cannot be created is a FileLockError that a retry would not fix', async () => {
    const { target } = await scratch();
    const blocker = path.join(path.dirname(target), 'blocker');
    await fs.writeFile(blocker, 'x');
    const err = await withFileLock(path.join(blocker, 'lexicon.yaml'), async () => undefined, { timeoutMs: 500 }).catch((e: unknown) => e);
    expect(isFileLockError(err)).toBe(true);
    expect(isHeldLockError(err)).toBe(false);
  });
});

describe('blockingFile', () => {
  it('names the file that sits where a directory should be, at any depth', async () => {
    const { target } = await scratch();
    const dir = path.dirname(target);
    const blocker = path.join(dir, 'blocker');
    await fs.writeFile(blocker, 'x');
    expect(await blockingFile(blocker)).toBe(blocker);
    expect(await blockingFile(path.join(blocker, 'a', 'b'))).toBe(blocker);
  });

  it('falls back to the directory asked about when nothing on the path is a file', async () => {
    const { target } = await scratch();
    const missing = path.join(path.dirname(target), 'nope', 'deeper');
    expect(await blockingFile(missing)).toBe(missing);
    expect(await blockingFile(path.dirname(target))).toBe(path.dirname(target));
  });
});
