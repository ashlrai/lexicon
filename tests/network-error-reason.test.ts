/**
 * Node's fetch hides why a request failed behind `TypeError: fetch failed`;
 * the real reason sits on `err.cause`. These pin the plain wording the registry
 * and the model download now show, and that an error with no known cause reads
 * exactly as before.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { networkErrorReason } from '../src/util/errors.js';
import { loadRegistryIndex } from '../src/core/registry.js';
import { ownNextStep } from '../src/cli/io.js';

const fetchFailed = (code: string): TypeError =>
  new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ${code} 127.0.0.1:1`), { code }) });

describe('networkErrorReason', () => {
  it.each([
    ['ECONNREFUSED', 'connection refused'],
    ['ENOTFOUND', 'host name did not resolve'],
    ['ETIMEDOUT', 'timed out'],
    ['CERT_HAS_EXPIRED', 'certificate has expired'],
  ])('%s becomes plain words and keeps the code', (code, words) => {
    const reason = networkErrorReason(fetchFailed(code));
    expect(reason).toContain(words);
    expect(reason).toContain(`(${code})`);
    expect(reason).not.toContain('fetch failed');
  });

  it('reads an AggregateError cause (happy eyeballs) through its first member', () => {
    const inner = Object.assign(new Error('x'), { code: 'ECONNREFUSED' });
    const err = new TypeError('fetch failed', { cause: Object.assign(new AggregateError([inner]), { code: undefined }) });
    expect(networkErrorReason(err)).toContain('(ECONNREFUSED)');
  });

  it('names a request timeout', () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    expect(networkErrorReason(timeout)).toContain('timed out');
  });

  // Catches: `--registry https://host:1/` (a port fetch refuses) read only
  // "fetch failed": the cause had a message but no code in the table.
  it('appends the cause message when its code is unknown or missing', () => {
    expect(networkErrorReason(new TypeError('fetch failed', { cause: new Error('bad port') }))).toBe('fetch failed (bad port)');
    const tls = Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' });
    expect(networkErrorReason(new TypeError('fetch failed', { cause: tls }))).toBe('fetch failed (self-signed certificate in certificate chain)');
  });

  it('keeps the original message when the cause adds nothing', () => {
    expect(networkErrorReason(new Error('fetch failed'))).toBe('fetch failed');
    expect(networkErrorReason(new TypeError('fetch failed', { cause: new Error('fetch failed') }))).toBe('fetch failed');
    expect(networkErrorReason(new TypeError('fetch failed', { cause: new Error('  ') }))).toBe('fetch failed');
    expect(networkErrorReason('plain string')).toBe('plain string');
  });
});

describe('registry fetch failure wording', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('says why the registry was unreachable, not just "fetch failed"', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(fetchFailed('ECONNREFUSED')));
    const caught = await loadRegistryIndex('https://example.com/index.json').catch((e: unknown) => e);
    expect((caught as Error).message).toContain('connection refused (nothing is listening at that address) (ECONNREFUSED)');
    expect(ownNextStep(caught)).toContain('--registry ./index.json');
  });
});
