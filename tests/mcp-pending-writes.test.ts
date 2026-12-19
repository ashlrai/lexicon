/**
 * The stdio server force-exits on disconnect, so the background writes a tool
 * starts (hit counts after normalize_transcript) are tracked and drained
 * first. The contract: drain waits for what is tracked, never longer than its
 * bound, and a write that fails neither blocks shutdown nor crashes the server.
 */
import { setImmediate as tick } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { drainPendingWrites, trackPendingWrite } from '../src/mcp/shared.js';

/** A promise the test settles by hand. */
function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Whether `p` has settled once the microtask and timer queues have had a turn. */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  void p.then(() => (done = true));
  await tick();
  return done;
}

describe('draining tracked background writes before exit', () => {
  it('resolves at once when nothing is tracked, and ignores an undefined write', async () => {
    trackPendingWrite(undefined);
    expect(await settled(drainPendingWrites(60_000))).toBe(true);
  });

  it('waits for every tracked write to land', async () => {
    const first = deferred();
    const second = deferred();
    trackPendingWrite(first.promise);
    trackPendingWrite(second.promise);
    const drain = drainPendingWrites(60_000);
    expect(await settled(drain)).toBe(false);
    first.resolve();
    expect(await settled(drain)).toBe(false);
    second.resolve();
    expect(await settled(drain)).toBe(true);
    // Landed writes are forgotten: the next drain has nothing to wait for.
    expect(await settled(drainPendingWrites(60_000))).toBe(true);
  });

  it('stops waiting at its bound, so a wedged write cannot stall shutdown', async () => {
    const wedged = deferred();
    trackPendingWrite(wedged.promise);
    try {
      const started = Date.now();
      await drainPendingWrites(40);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      wedged.resolve();
      await tick();
    }
  });

  // Catches: tracking a write that rejects left an unhandled rejection, which ends a Node process with exit 1.
  it('a write that fails neither blocks the drain nor surfaces as an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const failing = deferred();
      // The caller owns the failure (the server logs it); tracking adds no second, unowned one.
      failing.promise.catch(() => undefined);
      trackPendingWrite(failing.promise);
      const drain = drainPendingWrites(60_000);
      failing.reject(new Error('disk full'));
      expect(await settled(drain)).toBe(true);
      await tick();
      expect(unhandled).toEqual([]);
      expect(await settled(drainPendingWrites(60_000))).toBe(true);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
