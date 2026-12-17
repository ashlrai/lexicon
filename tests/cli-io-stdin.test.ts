/**
 * io.ts readStdinBytes / readStdin: the one stdin reader behind
 * `lexicon normalize` (unbounded, UTF-8) and `lexicon import -` (capped).
 */
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readStdin, readStdinBytes } from '../src/cli/io.js';

function fakeStdin(chunks: Array<string | Buffer>, isTTY = false): void {
  const stream = Object.assign(Readable.from(chunks), { isTTY });
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(stream as unknown as typeof process.stdin);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('readStdinBytes', () => {
  it('concatenates string and Buffer chunks', async () => {
    fakeStdin(['ab', Buffer.from('cd')]);
    expect((await readStdinBytes()).toString('utf8')).toBe('abcd');
  });

  it('throws the caller error as soon as the total passes maxBytes, and not at exactly maxBytes', async () => {
    const tooLarge = () => new Error('too large');
    fakeStdin([Buffer.alloc(4), Buffer.alloc(4)]);
    expect((await readStdinBytes({ maxBytes: 8, tooLarge })).length).toBe(8);
    fakeStdin([Buffer.alloc(4), Buffer.alloc(5)]);
    await expect(readStdinBytes({ maxBytes: 8, tooLarge })).rejects.toThrow('too large');
  });

  it('says how to finish on a terminal, on stderr, and nothing when piped', async () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    fakeStdin(['x'], true);
    await readStdinBytes();
    expect(err).toHaveBeenCalledWith('lexicon: reading text from stdin (press ctrl-D to finish)\n');
    err.mockClear();
    fakeStdin(['x'], false);
    await readStdinBytes();
    expect(err).not.toHaveBeenCalled();
  });
});

describe('readStdin', () => {
  it('decodes UTF-8, including a code point split across chunks', async () => {
    const bytes = Buffer.from('Bjørn', 'utf8');
    fakeStdin([bytes.subarray(0, 3), bytes.subarray(3)]);
    expect(await readStdin()).toBe('Bjørn');
  });
});
