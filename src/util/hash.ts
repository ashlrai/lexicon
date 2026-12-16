/**
 * The one sha256 helper. Pack checksums, pending-alias ids, import-preview
 * approval digests, the MCP pack-install preview digest, the trust check and
 * `lexicon review`'s change detection all hash this way.
 *
 * `node:crypto` is loaded on the first hash (see util/builtins.ts), so the
 * prompt hook, which imports this module on every prompt but rarely hashes,
 * does not pay for it.
 */
import { nodeCrypto } from './builtins.js';

/** Lowercase hex sha256 of `data` (a string is hashed as UTF-8). */
export function sha256Hex(data: Uint8Array | string): string {
  return nodeCrypto().createHash('sha256').update(data).digest('hex');
}
