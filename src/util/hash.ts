/**
 * The one synchronous sha256 helper. Pack checksums, pending-alias ids,
 * import-preview approval digests, the MCP pack-install preview digest and
 * `lexicon review`'s change detection all hash this way.
 *
 * Imports `node:crypto` statically, so it is for code that is not on the
 * prompt hook's cold path. The trust check, which the hook can reach, hashes
 * through `sha256OfBytes` in core/parsed-hash.ts, which loads `node:crypto`
 * on first use instead.
 */
import { createHash } from 'node:crypto';

/** Lowercase hex sha256 of `data` (a string is hashed as UTF-8). */
export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}
