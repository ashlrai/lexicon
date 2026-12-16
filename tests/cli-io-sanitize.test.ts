import { describe, expect, it } from 'vitest';
import {
  ensureNewline,
  ERROR_LINE_MAX_CHARS,
  ERROR_MAX_LINES,
  jsonOk,
  safeError,
  safeLines,
  safeMessage,
  safePath,
  tildify,
} from '../src/cli/io.js';

const ESC = '\u001b';

describe('terminal-safe printing', () => {
  it('safeLines keeps the line structure but strips escape sequences per line', () => {
    const out = safeLines(`one ${ESC}[31mred${ESC}[0m\ntwo`);
    expect(out.split('\n')).toHaveLength(2);
    expect(out).not.toContain(ESC);
  });
  it('safeMessage keeps a long path whole where safeLines would cut at 200', () => {
    const path = `/${'d'.repeat(300)}/file.yaml`;
    expect(safeMessage(`wrote ${path}`)).toContain(path);
    expect(safeLines(`wrote ${path}`)).not.toContain(path);
  });
  it('safeMessage caps absurd lines at ERROR_LINE_MAX_CHARS', () => {
    expect(safeMessage('x'.repeat(ERROR_LINE_MAX_CHARS * 2)).length).toBeLessThanOrEqual(ERROR_LINE_MAX_CHARS);
  });
  it('safePath cannot start a new line or inject an escape', () => {
    const out = safePath(`/tmp/a\nlexicon: fake${ESC}[2J`);
    expect(out).not.toContain('\n');
    expect(out).not.toContain(ESC);
  });
});

describe('safeError', () => {
  it('drops blank lines and handles CRLF', () => {
    expect(safeError('first\r\n\r\n  \r\nsecond\n')).toBe('first\nsecond');
  });
  it('shows ERROR_MAX_LINES lines then counts the rest', () => {
    const lines = Array.from({ length: ERROR_MAX_LINES + 3 }, (_, i) => `line ${i}`);
    const out = safeError(lines.join('\n')).split('\n');
    expect(out).toHaveLength(ERROR_MAX_LINES + 1);
    expect(out[ERROR_MAX_LINES - 1]).toBe(`line ${ERROR_MAX_LINES - 1}`);
    expect(out[ERROR_MAX_LINES]).toBe('  ... and 3 more lines');
  });
  it('uses the singular for exactly one extra line', () => {
    const lines = Array.from({ length: ERROR_MAX_LINES + 1 }, (_, i) => `l${i}`);
    expect(safeError(lines.join('\n')).endsWith('... and 1 more line')).toBe(true);
  });
  it('strips escapes from a server-supplied message', () => {
    expect(safeError(`bad ${ESC}[31mfile${ESC}[0m`)).not.toContain(ESC);
  });
});

describe('small helpers', () => {
  it('tildify shortens only paths strictly inside home', () => {
    expect(tildify('/home/u/.config/lexicon/serve.json', '/home/u')).toBe('~/.config/lexicon/serve.json');
    expect(tildify('/home/u', '/home/u')).toBe('/home/u');
    expect(tildify('/home/user2/x', '/home/u')).toBe('/home/user2/x');
    expect(tildify('/etc/hosts', '/home/u')).toBe('/etc/hosts');
  });
  it('ensureNewline adds one only when missing and leaves empty text empty', () => {
    expect(ensureNewline('a')).toBe('a\n');
    expect(ensureNewline('a\n')).toBe('a\n');
    expect(ensureNewline('')).toBe('');
  });
  it('jsonOk puts ok first so success and JsonError are told apart by one key', () => {
    const doc = jsonOk({ terms: 2 });
    expect(Object.keys(doc)).toEqual(['ok', 'terms']);
    expect(doc.ok).toBe(true);
  });
});
