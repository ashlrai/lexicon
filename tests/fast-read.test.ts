/**
 * The fast-read argv gate (src/daemon/fast-read.ts): `lexicon` runs
 * `isFastRead` on every invocation, before it knows whether the resident
 * expander can answer. Only the read-only commands (list, ls, stats, path,
 * export) without a flag that reads stdin, writes a file, or changes who
 * owns the output may go over the socket; everything else takes the direct
 * CLI path. The daemon re-runs the same check on the request, so this table
 * is the contract both sides enforce.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isFastRead } from '../src/daemon/fast-read.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('isFastRead', () => {
  it('answers true for exactly the five read commands', () => {
    for (const argv of [['list'], ['ls'], ['stats'], ['path'], ['export'], ['export', 'espanso']]) {
      expect(isFastRead(argv), argv.join(' ')).toBe(true);
    }
  });

  it('never routes a command that writes, prompts or speaks its own protocol', () => {
    // `terms` prints the same table as `list` but is not on the socket: the
    // daemon's cli-read switch has no case for it.
    for (const argv of [
      ['terms'],
      ['add', 'Ashlr.AI', 'Ashler'],
      ['remove', 'Ashlr.AI'],
      ['normalize', 'Ashler'],
      ['learn', 'Ashler', 'Ashlr.AI'],
      ['doctor'],
      ['pending'],
      ['suggest'],
      ['harvest'],
      ['hook'],
      ['mcp'],
      ['daemon'],
      ['voice'],
      ['setup'],
      ['test-select'],
      ['lst'],
      [''],
      [],
    ]) {
      expect(isFastRead(argv), argv.join(' ')).toBe(false);
    }
  });

  it('never routes a flag that leaves the read-only contract', () => {
    for (const argv of [
      ['list', '--help'],
      ['list', '-h'],
      ['list', '--version'],
      ['list', '-V'],
      ['list', '--debug'],
      ['list', '--out', 'f'],
      ['list', '--out=f'],
      ['export', 'json', '--out', 'f'],
      ['export', 'json', '--out=f'],
    ]) {
      expect(isFastRead(argv), argv.join(' ')).toBe(false);
    }
  });

  it('matches the excluded flags exactly: lookalikes pass the gate and fail in commander', () => {
    // --output and --outfile are not real flags; the gate passes them, the
    // daemon's commander run refuses them, and the client falls back.
    for (const argv of [['stats', '--outfile'], ['path', '--output=f'], ['list', '--debugger']]) {
      expect(isFastRead(argv), argv.join(' ')).toBe(true);
    }
  });

  it('routes read options the daemon can honor, including --cwd and --json', () => {
    for (const argv of [
      ['list', '--json'],
      ['list', '--full'],
      ['list', '--category', 'brand'],
      ['list', '--query', 'ashlr'],
      ['list', '--limit', '5', '--offset', '10'],
      ['list', '--cwd', '/other/repo'],
      ['ls', '--json'],
      ['stats', '--json'],
      ['path', '--json'],
      ['export', '--json'],
      ['export', 'wispr', '--limit', '3'],
    ]) {
      expect(isFastRead(argv), argv.join(' ')).toBe(true);
    }
  });

  it('is off under LEXICON_DEBUG=1 so the direct CLI owns the stack trace', () => {
    vi.stubEnv('LEXICON_DEBUG', '1');
    for (const argv of [['list'], ['stats'], ['path'], ['export'], ['ls']]) {
      expect(isFastRead(argv), argv.join(' ')).toBe(false);
    }
    // Any other value is not the debug switch.
    vi.stubEnv('LEXICON_DEBUG', '0');
    expect(isFastRead(['list'])).toBe(true);
  });
});
