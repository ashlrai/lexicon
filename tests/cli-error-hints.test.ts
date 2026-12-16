import { describe, expect, it } from 'vitest';
import { debugRequested, fail, systemErrorHint } from '../src/cli/io.js';
import type { IO } from '../src/cli/args.js';

function capture(): { io: IO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) } as IO, out, err };
}
function sysErr(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

const CODES = [
  'EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST',
  'EBUSY', 'EMFILE', 'ELOOP', 'ENAMETOOLONG', 'EADDRINUSE', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT',
];

describe('system error hints', () => {
  it.each(CODES)('%s names why and a command to run', (code) => {
    const hint = systemErrorHint(sysErr(code, `${code}: boom`));
    expect(hint).toBeTruthy();
    expect(hint).toMatch(/:/);
  });

  it('has no hint for an unknown code or a plain error', () => {
    expect(systemErrorHint(sysErr('EWEIRD', 'x'))).toBeUndefined();
    expect(systemErrorHint(new Error('x'))).toBeUndefined();
    expect(systemErrorHint(null)).toBeUndefined();
  });

  it('fail prints message then hint, with no stack by default', () => {
    const { io, err } = capture();
    const code = fail(io, sysErr('ENOSPC', "ENOSPC: no space left on device, write"), false);
    expect(code).toBe(1);
    expect(err[0]).toContain('ENOSPC');
    expect(err[1]).toContain('disk is full');
    expect(err.join('')).not.toMatch(/\n\s+at /);
  });

  it('fail puts the hint in the --json nextStep', () => {
    const { io, out } = capture();
    fail(io, sysErr('EACCES', "EACCES: permission denied, open '/x'"), true);
    expect(JSON.parse(out.join(''))).toMatchObject({ ok: false, nextStep: expect.stringContaining('chmod') });
  });

  it('debugRequested reads --debug or LEXICON_DEBUG=1', () => {
    expect(debugRequested(['node', 'x', 'list'], {})).toBe(false);
    expect(debugRequested(['node', 'x', 'list', '--debug'], {})).toBe(true);
    expect(debugRequested(['node', 'x'], { LEXICON_DEBUG: '1' })).toBe(true);
  });

  it('fail prints the stack under LEXICON_DEBUG=1', () => {
    const prev = process.env.LEXICON_DEBUG;
    process.env.LEXICON_DEBUG = '1';
    try {
      const { io, err } = capture();
      fail(io, new Error('kaboom'), false);
      expect(err.join('')).toMatch(/\bat /);
    } finally {
      if (prev === undefined) delete process.env.LEXICON_DEBUG;
      else process.env.LEXICON_DEBUG = prev;
    }
  });
});
