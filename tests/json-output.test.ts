/**
 * The `--json=v1` transport (src/cli/json-output.ts): agents ask for a stable
 * envelope and every stdout write a handler makes becomes
 * `{ schemaVersion: 1, ok, data }`. `jsonInvocation` rewrites `--json=<v>`
 * into the plain `--json` commanders and handlers already know, but only
 * before `--`: a version flag inside dictated text stays literal. `jsonV1`
 * derives `ok` from the document; `versionedIO` is the boundary that wraps
 * each write.
 */
import { describe, expect, it } from 'vitest';
import { jsonInvocation, jsonV1, versionedIO } from '../src/cli/json-output.js';
import { formatJson } from '../src/util/text.js';
import type { IO } from '../src/cli/args.js';
import { makeIO } from './helpers.js';

describe('jsonV1', () => {
  it('wraps data with schemaVersion 1 and derives ok from ok:false fields', () => {
    expect(jsonV1({ terms: 3 })).toEqual({ schemaVersion: 1, ok: true, data: { terms: 3 } });
    expect(jsonV1({ ok: false, error: 'nope' }).ok).toBe(false);
    // Only a top-level `ok: false` (or one in an array member) fails the
    // envelope; a nested or truthy ok does not.
    expect(jsonV1({ ok: 0 }).ok).toBe(true);
    expect(jsonV1({ data: { ok: false } }).ok).toBe(true);
    expect(jsonV1([]).ok).toBe(true);
    expect(jsonV1([{ ok: true }, { ok: false }]).ok).toBe(false);
    expect(jsonV1('plain').ok).toBe(true);
  });
});

describe('jsonInvocation', () => {
  it('normalizes --json=<version> to --json and reports the version', () => {
    expect(jsonInvocation(['list', '--json=v1'])).toEqual({ args: ['list', '--json'], version: 'v1' });
    expect(jsonInvocation(['--json=v2', 'stats'])).toEqual({ args: ['--json', 'stats'], version: 'v2' });
    expect(jsonInvocation(['--json='])).toEqual({ args: ['--json'], version: '' });
    // Bare --json and other flags are untouched: no versioned transport.
    expect(jsonInvocation(['list', '--json'])).toEqual({ args: ['list', '--json'], version: undefined });
    expect(jsonInvocation(['list'])).toEqual({ args: ['list'], version: undefined });
    expect(jsonInvocation(['list', '--jsonx=v1'])).toEqual({ args: ['list', '--jsonx=v1'], version: undefined });
  });

  it('keeps flags after `--` literal, since they are the command\'s text', () => {
    expect(jsonInvocation(['normalize', '--', '--json=v1'])).toEqual({
      args: ['normalize', '--', '--json=v1'],
      version: undefined,
    });
    expect(jsonInvocation(['normalize', '--json=v1', '--', '-v', '--json=v2'])).toEqual({
      args: ['normalize', '--json', '--', '-v', '--json=v2'],
      version: 'v1',
    });
  });

  it('lets a later version replace v1 but never a non-v1: the first real version wins', () => {
    // `v1` is the understood default, so it is a placeholder a later flag can
    // override; once another version is named it sticks and run.ts refuses it.
    expect(jsonInvocation(['--json=v1', '--json=v2']).version).toBe('v2');
    expect(jsonInvocation(['--json=v2', '--json=v1']).version).toBe('v2');
    expect(jsonInvocation(['--json=v1', '--json=v1']).version).toBe('v1');
    expect(jsonInvocation(['--json=v2', '--json=v3']).version).toBe('v2');
  });
});

describe('versionedIO', () => {
  it('wraps each stdout document in the v1 envelope and passes stderr through', () => {
    const base = makeIO();
    const io = versionedIO(base);
    io.stdout(JSON.stringify({ terms: [] }));
    io.stderr('warn: something\n');
    expect(JSON.parse(base.out)).toEqual({ schemaVersion: 1, ok: true, data: { terms: [] } });
    expect(base.out.endsWith('\n')).toBe(true);
    expect(base.err).toBe('warn: something\n');
  });

  it('marks the envelope ok:false when the document says it failed', () => {
    const base = makeIO();
    versionedIO(base).stdout(JSON.stringify({ ok: false, error: 'no terms' }));
    expect(JSON.parse(base.out)).toMatchObject({ schemaVersion: 1, ok: false, data: { ok: false, error: 'no terms' } });
  });

  it('formats like printJson, so --json=v1 reads like every other document', () => {
    const base = makeIO();
    versionedIO(base).stdout('{"a":1}');
    const doc = { schemaVersion: 1, ok: true, data: { a: 1 } };
    expect(base.out).toBe(formatJson(doc));
  });

  it('throws on a non-JSON write: handlers owe the protocol one whole document per call', () => {
    const io = versionedIO(makeIO());
    // The contract is "one complete JSON document per stdout call": a stray
    // text write is a handler bug and must surface, never silently pass.
    expect(() => io.stdout('not json\n')).toThrow(SyntaxError);
    expect(() => io.stdout('{"a":1}\n{"b":2}\n')).toThrow(SyntaxError);
  });

  it('keeps the io object shape: stdout and stderr are the only channels', () => {
    const base: IO = { stdout: () => undefined, stderr: () => undefined };
    const io: IO = versionedIO(base);
    expect(Object.keys(io).sort()).toEqual(['stderr', 'stdout']);
  });
});
