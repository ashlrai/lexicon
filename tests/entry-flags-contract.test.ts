/**
 * Behavior contract for the lean entry-stub helpers: which argv answers
 * --version/--help without loading anything, and the debug switch.
 */
import { describe, expect, it } from 'vitest';
import { packageVersion } from '../src/util/package.js';
import { HOOK_USAGE, MCP_USAGE, entryFlagOutput } from '../src/util/flag-output.js';
import { debugRequested } from '../src/util/debug.js';

const here = import.meta.url;

describe('entryFlagOutput', () => {
  it('answers --version and -v with the package version, ahead of any help flag', () => {
    const v = packageVersion(here);
    expect(v).toMatch(/^\d+\.\d+\.\d+/);
    expect(entryFlagOutput(['--version'], here, MCP_USAGE)).toBe(v);
    expect(entryFlagOutput(['-v'], here, MCP_USAGE)).toBe(v);
    expect(entryFlagOutput(['--help', '--version'], here, MCP_USAGE)).toBe(v);
  });

  it('answers --help and -h with the usage line it was given', () => {
    expect(entryFlagOutput(['--help'], here, MCP_USAGE)).toBe(MCP_USAGE);
    expect(entryFlagOutput(['-h'], here, HOOK_USAGE)).toBe(HOOK_USAGE);
  });

  it('lets any other argv through so the server or hook starts normally', () => {
    expect(entryFlagOutput([], here, MCP_USAGE)).toBeUndefined();
    expect(entryFlagOutput(['--stdio'], here, MCP_USAGE)).toBeUndefined();
    expect(entryFlagOutput(['--versions', '-V'], here, MCP_USAGE)).toBeUndefined();
  });

  it('usage lines name their binary and the stdin/stdio contract, with no em-dash', () => {
    expect(MCP_USAGE).toMatch(/^Usage: lexicon-mcp /);
    expect(HOOK_USAGE).toMatch(/^Usage: hook\.mjs /);
    expect(HOOK_USAGE).toContain('stdin');
    expect(`${MCP_USAGE}${HOOK_USAGE}`).not.toContain('\u2014');
  });
});

describe('debugRequested', () => {
  const argv = (...rest: string[]): string[] => ['node', 'lexicon', ...rest];

  it('is on for LEXICON_DEBUG=1 or a --debug flag, off otherwise', () => {
    expect(debugRequested(argv('list'), {})).toBe(false);
    expect(debugRequested(argv('list', '--debug'), {})).toBe(true);
    expect(debugRequested(argv('list'), { LEXICON_DEBUG: '1' })).toBe(true);
    expect(debugRequested(argv('list'), { LEXICON_DEBUG: '0' })).toBe(false);
    expect(debugRequested(argv('list'), { LEXICON_DEBUG: 'true' })).toBe(false);
  });

  it('ignores --debug after a bare -- (it is data for the command)', () => {
    expect(debugRequested(argv('add', '--', '--debug'), {})).toBe(false);
    expect(debugRequested(argv('--debug', '--', 'x'), {})).toBe(true);
  });

  it('does not read the node binary or script name as flags', () => {
    expect(debugRequested(['--debug', '--debug'], {})).toBe(false);
  });
});
