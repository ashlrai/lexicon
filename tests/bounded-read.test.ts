import { execFileSync } from 'node:child_process';
import { promises as fs, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_LEXICON_BYTES } from '../src/core/store.js';
import { BoundedReadError, isBoundedReadError, readBoundedRegularFile, readRegularFileTail } from '../src/util/bounded-read.js';

// The reader behind the trust gate's reads of someone else's repo files: it
// must only ever read a regular file, never more than the cap, and never block.

let tmp: string;
const posix = process.platform !== 'win32';

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-bounded-')));
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

async function write(name: string, content: string | Buffer): Promise<string> {
  const p = path.join(tmp, name);
  await fs.writeFile(p, content);
  return p;
}

describe('readBoundedRegularFile', () => {
  it('returns the bytes of a small file', async () => {
    const p = await write('a.yaml', 'version: 1\n');
    const r = await readBoundedRegularFile(p, 1024);
    expect(r.bytes.toString('utf8')).toBe('version: 1\n');
  });

  it('returns an empty buffer for an empty file', async () => {
    const r = await readBoundedRegularFile(await write('empty', ''), 1024);
    expect(r.bytes.length).toBe(0);
  });

  it('finishes reading an empty file with a zero-byte limit', async () => {
    const r = await readBoundedRegularFile(await write('empty-zero-limit', ''), 0);
    expect(r.bytes).toEqual(Buffer.alloc(0));
    expect(r.bytes.length).toBeLessThanOrEqual(0);
  }, 1000);

  it('accepts a file of exactly maxBytes and refuses one byte more', async () => {
    const ok = await readBoundedRegularFile(await write('at', Buffer.alloc(100, 97)), 100);
    expect(ok.bytes.length).toBe(100);
    const err = await readBoundedRegularFile(await write('over', Buffer.alloc(101, 97)), 100).catch((e) => e);
    expect(isBoundedReadError(err)).toBe(true);
    expect(err.reason).toBe('too-large');
    expect(err.size).toBe(101);
  });

  it('accepts a file at MAX_LEXICON_BYTES and rejects one byte more', async () => {
    const atLimit = Buffer.alloc(MAX_LEXICON_BYTES, 97);
    const ok = await readBoundedRegularFile(await write('at-limit', atLimit), MAX_LEXICON_BYTES);
    expect(ok.bytes.equals(atLimit)).toBe(true);

    const overLimit = await write('over-limit', Buffer.alloc(MAX_LEXICON_BYTES + 1, 97));
    const err = await readBoundedRegularFile(overLimit, MAX_LEXICON_BYTES).catch((e) => e);
    expect(isBoundedReadError(err)).toBe(true);
    expect(err.reason).toBe('too-large');
    expect(err.size).toBe(MAX_LEXICON_BYTES + 1);
    expect(err.message).toBe(`${overLimit} is ${MAX_LEXICON_BYTES + 1} bytes`);
  });

  it('reads a file larger than the 64 KiB read-ahead without truncating it', async () => {
    const big = Buffer.alloc(200 * 1024, 'x');
    const r = await readBoundedRegularFile(await write('big', big), 1024 * 1024);
    expect(r.bytes.equals(big)).toBe(true);
  });

  it('rejects a directory as not-regular', async () => {
    const err = await readBoundedRegularFile(tmp, 1024).catch((e) => e);
    expect(err).toBeInstanceOf(BoundedReadError);
    expect(err.reason).toBe('not-regular');
    expect(err.message).toContain('is not a regular file');
  });

  it('rejects a missing path with ENOENT, not a BoundedReadError', async () => {
    const err = await readBoundedRegularFile(path.join(tmp, 'nope'), 1024).catch((e) => e);
    expect(isBoundedReadError(err)).toBe(false);
    expect(err.code).toBe('ENOENT');
  });

  it.runIf(posix)('reports the permission bits', async () => {
    const p = await write('mode', 'x');
    await fs.chmod(p, 0o640);
    expect((await readBoundedRegularFile(p, 1024)).mode).toBe(0o640);
  });

  it.runIf(posix)('follows a symlink to a regular file', async () => {
    const target = await write('target', 'hello');
    const link = path.join(tmp, 'link');
    await fs.symlink(target, link);
    expect((await readBoundedRegularFile(link, 1024)).bytes.toString()).toBe('hello');
  });

  it.runIf(posix && existsDev('/dev/zero'))('refuses a symlink to /dev/zero without reading it', async () => {
    const link = path.join(tmp, 'zero');
    await fs.symlink('/dev/zero', link);
    const err = await readBoundedRegularFile(link, 1024).catch((e) => e);
    expect(isBoundedReadError(err)).toBe(true);
    expect(err.reason).toBe('not-regular');
  });

  it.runIf(posix)('refuses a FIFO without blocking', async () => {
    const fifo = path.join(tmp, 'fifo');
    try {
      execFileSync('mkfifo', [fifo]);
    } catch {
      return; // no mkfifo on this system
    }
    const err = await readBoundedRegularFile(fifo, 1024).catch((e) => e);
    expect(isBoundedReadError(err)).toBe(true);
    expect(err.reason).toBe('not-regular');
  });
});

describe('isBoundedReadError', () => {
  it('is true for a BoundedReadError and false for anything else', () => {
    expect(isBoundedReadError(new BoundedReadError('/x', 'too-large', 5))).toBe(true);
    expect(isBoundedReadError(new Error('x'))).toBe(false);
    expect(isBoundedReadError('x')).toBe(false);
    expect(isBoundedReadError(undefined)).toBe(false);
  });
  it('words the two reasons differently', () => {
    expect(new BoundedReadError('/x', 'too-large', 5).message).toBe('/x is 5 bytes');
    expect(new BoundedReadError('/x', 'too-large').message).toBe('/x is more than the limit of bytes');
    expect(new BoundedReadError('/x', 'not-regular').message).toBe('/x is not a regular file');
  });
});

function existsDev(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}


describe('readRegularFileTail', () => {
  it('keeps a complete first record when the byte limit lands on its boundary', async () => {
    const p = await write('history', 'old\nfirst\nlast\n');
    expect(await readRegularFileTail(p, Buffer.byteLength('first\nlast\n'))).toBe('first\nlast\n');
  });

  it('keeps an entire final record that exactly fills the byte limit', async () => {
    const p = await write('history', 'old\nlast\n');
    expect(await readRegularFileTail(p, 5)).toBe('last\n');
  });

  it('drops only the record cut by a non-boundary byte limit', async () => {
    const p = await write('history', 'old\nfirst\nlast\n');
    expect(await readRegularFileTail(p, 9)).toBe('last\n');
  });

  it('uses byte boundaries for Unicode records', async () => {
    const p = await write('history', 'old\n你好\nlast\n');
    expect(await readRegularFileTail(p, Buffer.byteLength('你好\nlast\n'))).toBe('你好\nlast\n');
    expect(await readRegularFileTail(p, Buffer.byteLength('你好\nlast\n') - 1)).toBe('last\n');
  });

  it('returns no partial record when the bounded tail has no newline', async () => {
    expect(await readRegularFileTail(await write('history', 'old\nunfinished'), 4)).toBe('');
  });

  it('preserves short files and returns empty for a zero-byte limit', async () => {
    const p = await write('history', 'last\n');
    expect(await readRegularFileTail(p, 20)).toBe('last\n');
    expect(await readRegularFileTail(p, 0)).toBe('');
    expect(await readRegularFileTail(await write('empty', ''), 5)).toBe('');
  });
});

// Both readers check the path, open it, then check the descriptor: the file
// belongs to someone else and can change at any point in between. These tests
// make that change at the exact moment, by doing it inside the open or the
// fstat, so the outcome does not depend on winning a race.
describe('a file that changes while it is being read', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Runs `change` once, just before the reader's open(2) goes through. */
  function beforeOpen(change: () => Promise<void>): void {
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
      await change();
      return realOpen(...args);
    });
  }

  /** Runs `change` once, just after the reader's fstat of the open descriptor. */
  function afterFstat(change: () => Promise<void>): void {
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      const realStat = handle.stat.bind(handle);
      vi.spyOn(handle, 'stat').mockImplementationOnce(async () => {
        const st = await realStat();
        await change();
        return st;
      });
      return handle;
    });
  }

  it('refuses a file that grew past the cap between the check and the open', async () => {
    const p = await write('grows', Buffer.alloc(50, 97));
    beforeOpen(() => fs.appendFile(p, Buffer.alloc(100, 98)));
    const err = await readBoundedRegularFile(p, 100).catch((e) => e);
    expect(isBoundedReadError(err)).toBe(true);
    expect(err.reason).toBe('too-large');
    expect(err.size).toBe(150);
  });

  it.runIf(posix)('refuses a path swapped for a directory between the check and the open', async () => {
    const p = await write('swapped', 'version: 1\n');
    beforeOpen(async () => {
      await fs.rm(p);
      await fs.mkdir(p);
    });
    const err = await readBoundedRegularFile(p, 1024).catch((e) => e);
    expect(isBoundedReadError(err)).toBe(true);
    expect(err.reason).toBe('not-regular');
  });

  // The size the descriptor reported is not a promise: whatever is appended
  // afterwards, the caller never gets more than maxBytes.
  it('refuses a file that grows past the cap after its size was checked, reading at most one byte over', async () => {
    const p = await write('appended', Buffer.alloc(10, 97));
    afterFstat(() => fs.appendFile(p, Buffer.alloc(5 * 1024 * 1024, 98)));
    const err = await readBoundedRegularFile(p, 1024).catch((e) => e);
    expect(isBoundedReadError(err)).toBe(true);
    expect(err.reason).toBe('too-large');
    expect(err.size).toBe(1025);
  });

  it('returns a file that grows within the cap whole, past the read-ahead it sized for the old length', async () => {
    const p = await write('appended-ok', Buffer.alloc(10, 97));
    const more = Buffer.alloc(300 * 1024, 98);
    afterFstat(() => fs.appendFile(p, more));
    const r = await readBoundedRegularFile(p, 1024 * 1024);
    expect(r.bytes.equals(Buffer.concat([Buffer.alloc(10, 97), more]))).toBe(true);
  });

  it('accepts a file that grows to exactly the cap and refuses one byte more', async () => {
    const at = await write('to-cap', Buffer.alloc(10, 97));
    afterFstat(() => fs.appendFile(at, Buffer.alloc(200_000 - 10, 98)));
    expect((await readBoundedRegularFile(at, 200_000)).bytes.length).toBe(200_000);

    const over = await write('past-cap', Buffer.alloc(10, 97));
    afterFstat(() => fs.appendFile(over, Buffer.alloc(200_000 - 9, 98)));
    const err = await readBoundedRegularFile(over, 200_000).catch((e) => e);
    expect(err.reason).toBe('too-large');
    expect(err.size).toBe(200_001);
  });

  it('returns what is left of a file truncated after its size was checked', async () => {
    const p = await write('truncated', Buffer.alloc(100_000, 97));
    afterFstat(() => fs.truncate(p, 7));
    expect((await readBoundedRegularFile(p, 1024 * 1024)).bytes.toString()).toBe('aaaaaaa');
  });

  it('closes the descriptor when it refuses', async () => {
    const p = await write('closed', Buffer.alloc(10, 97));
    let closed = 0;
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
      await fs.appendFile(p, Buffer.alloc(100, 98));
      const handle = await realOpen(...args);
      const realClose = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        closed += 1;
        return realClose();
      });
      return handle;
    });
    await expect(readBoundedRegularFile(p, 50)).rejects.toMatchObject({ reason: 'too-large' });
    expect(closed).toBe(1);
  });

  describe('readRegularFileTail', () => {
    it('is undefined for a missing file and rejects a directory with EINVAL', async () => {
      expect(await readRegularFileTail(path.join(tmp, 'nope'), 100)).toBeUndefined();
      await expect(readRegularFileTail(tmp, 100)).rejects.toMatchObject({ code: 'EINVAL', message: `${tmp} is not a regular file` });
    });

    it.runIf(posix)('rejects a FIFO without blocking on it', async () => {
      const fifo = path.join(tmp, 'tail-fifo');
      try {
        execFileSync('mkfifo', [fifo]);
      } catch {
        return; // no mkfifo on this system
      }
      await expect(readRegularFileTail(fifo, 100)).rejects.toMatchObject({ code: 'EINVAL' });
    }, 2000);

    it.runIf(posix)('rejects a path swapped for a directory between the check and the open', async () => {
      const p = await write('history-swapped', 'old\nlast\n');
      beforeOpen(async () => {
        await fs.rm(p);
        await fs.mkdir(p);
      });
      await expect(readRegularFileTail(p, 100)).rejects.toMatchObject({ code: 'EINVAL' });
    });

    it('is undefined when the file is removed between the check and the open', async () => {
      const p = await write('history-gone', 'old\nlast\n');
      beforeOpen(() => fs.rm(p));
      expect(await readRegularFileTail(p, 100)).toBeUndefined();
    });

    // The history writer rotates the file; a reader mid-rotation must come
    // back with complete lines or nothing, never wait for bytes that are gone.
    it('returns only complete lines, without waiting, when the file is truncated after its size was checked', async () => {
      const p = await write('history-rotated', 'one\ntwo\nthree\nfour\n');
      afterFstat(() => fs.truncate(p, 8));
      expect(await readRegularFileTail(p, 100)).toBe('one\ntwo\n');

      const q = await write('history-rotated-tail', 'one\ntwo\nthree\nfour\n');
      afterFstat(() => fs.truncate(q, 8));
      // The bounded tail started past what is left: nothing, not a partial line.
      expect(await readRegularFileTail(q, 6)).toBe('');
    }, 2000);
  });
});
