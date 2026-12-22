/**
 * Fixed defaults so clients can find the local API without reading serve.json,
 * and the few protocol constants the server and the browser extension must
 * agree on. Split out of config.ts so CLI help can name the port without
 * loading the core; dependency-free apart from `isRecord`, so the extension
 * bundles it (extension/src/shared.ts) instead of keeping its own copy.
 */
import { isRecord } from '../util/record.js';

export const DEFAULT_PORT = 41733;
export const DEFAULT_HOST = '127.0.0.1';

/** Path of the extension pairing page (`lexicon serve --pair` opens it, extension/src/pair.ts runs on it). */
export const PAIR_PATH = '/pair';
/** `<meta name>` attributes the pairing page carries; extension/src/pair.ts reads the same names. */
export const PAIR_META = { token: 'lexicon-token', port: 'lexicon-port', version: 'lexicon-version' } as const;

/**
 * Either case of hex: a hand-edited token in upper case was "no usable token"
 * and replaced, breaking every client given it. The bearer check stays exact
 * and constant-time (`tokenMatches` in server.ts compares the bytes), so
 * `ABCD...` and `abcd...` are different tokens; the case only stops counting
 * as malformed.
 */
export const TOKEN_RE = /^[0-9a-fA-F]{32,128}$/;

/**
 * A /health body with lexicon serve's shape (server.ts HealthResponse): a
 * boolean `ok`, a non-empty `version` string and a whole-number `terms`. Any
 * `{ ok: true }` used to count, so another program on the port read as the
 * server. The extension takes either `ok` (it reports a failing server);
 * `isLexiconHealth` in config.ts also requires `ok: true`.
 */
export function isHealthBody(body: unknown): body is { ok: boolean; version: string; terms: number } {
  return (
    isRecord(body) &&
    typeof body.ok === 'boolean' &&
    typeof body.version === 'string' &&
    body.version.length > 0 &&
    Number.isInteger(body.terms) &&
    (body.terms as number) >= 0
  );
}
