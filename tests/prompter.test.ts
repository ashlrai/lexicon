/**
 * The real readline prompter (`createPrompter`), which every interactive
 * command (setup, review, trust, import --guided, pack add) asks through.
 * The other suites script a fake `Prompter`, so what a person's keystrokes do
 * is pinned here, over in-memory streams.
 */
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { PromptClosedError, createPrompter, onlyStdoutRedirected } from '../src/cli/prompt.js';
import type { Prompter } from '../src/cli/prompt.js';

interface Session {
  prompter: Prompter;
  /** Type `text` (include the `\n` for Enter). */
  type(text: string): void;
  /** Close stdin, as ctrl-D or the end of a pipe does. */
  eof(): void;
  /** Everything written to the output so far. */
  shown(): string;
}

const open: Prompter[] = [];

function session(): Session {
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = '';
  output.on('data', (chunk: Buffer) => {
    shown += chunk.toString('utf8');
  });
  const prompter = createPrompter({ input, output });
  open.push(prompter);
  return { prompter, type: (text) => void input.write(text), eof: () => void input.end(), shown: () => shown };
}

afterEach(() => {
  for (const p of open.splice(0)) p.close();
});

const PACKS = [
  { label: 'developer', value: 'dev' },
  { label: 'ai', value: 'ai' },
  { label: 'legal', value: 'legal' },
];

describe('ask', () => {
  it('returns the trimmed line, and the default on a bare Enter', async () => {
    const s = session();
    s.type('  Ashlr.AI  \n\n\n');
    expect(await s.prompter.ask('canonical?')).toBe('Ashlr.AI');
    expect(await s.prompter.ask('category?', { default: 'brand' })).toBe('brand');
    expect(await s.prompter.ask('note?')).toBe('');
  });

  it('shows the question with its default, and no colour codes off a terminal', async () => {
    const s = session();
    s.type('\n');
    await s.prompter.ask('category?', { default: 'brand' });
    expect(s.shown()).toBe('category? [brand] ');
  });
});

describe('confirm', () => {
  it('takes y, yes, n and no in any case, and the default on Enter', async () => {
    const s = session();
    s.type('y\nYES\nn\nNo\n\n\n');
    expect(await s.prompter.confirm('ok?')).toBe(true);
    expect(await s.prompter.confirm('ok?')).toBe(true);
    expect(await s.prompter.confirm('ok?', true)).toBe(false);
    expect(await s.prompter.confirm('ok?', true)).toBe(false);
    expect(await s.prompter.confirm('ok?')).toBe(false);
    expect(await s.prompter.confirm('ok?', true)).toBe(true);
  });

  it('asks again on anything else, so a typo is never read as a yes or a no', async () => {
    const s = session();
    s.type('maybe\nyep\ny\n');
    expect(await s.prompter.confirm('write the file?')).toBe(true);
    expect(s.shown()).toBe('write the file? [y/N] '.repeat(3));
  });

  it('names the default in the hint', async () => {
    const s = session();
    s.type('\n');
    await s.prompter.confirm('install?', true);
    expect(s.shown()).toBe('install? [Y/n] ');
  });
});

describe('choose (single)', () => {
  it('lists the choices numbered from 1 and returns the one picked', async () => {
    const s = session();
    s.type('2\n');
    expect(await s.prompter.choose('which pack?', PACKS)).toEqual(['ai']);
    expect(s.shown()).toBe('which pack?\n  1) developer\n  2) ai\n  3) legal\nnumber [1] ');
  });

  it('Enter picks the first choice', async () => {
    const s = session();
    s.type('\n');
    expect(await s.prompter.choose('which pack?', PACKS)).toEqual(['dev']);
  });

  it('asks again for a number outside the list, saying the range', async () => {
    const s = session();
    s.type('0\n4\nai\n3\n');
    expect(await s.prompter.choose('which pack?', PACKS)).toEqual(['legal']);
    expect(s.shown().match(/enter a number between 1 and 3\n/g)).toHaveLength(3);
  });

  // Catches: the answer was read with parseInt, which stops at the first
  // character that is not a digit, so `2x`, `1.9` and `1 3` each picked a
  // choice instead of being asked again.
  it('asks again for an answer that only starts with a number', async () => {
    const s = session();
    s.type('2x\n1.9\n1 3\n3\n');
    expect(await s.prompter.choose('which pack?', PACKS)).toEqual(['legal']);
    expect(s.shown().match(/enter a number between 1 and 3\n/g)).toHaveLength(3);
  });

  it('answers an empty list with nothing, without asking', async () => {
    const s = session();
    expect(await s.prompter.choose('which pack?', [])).toEqual([]);
    expect(await s.prompter.choose('which packs?', [], { multi: true })).toEqual([]);
    expect(s.shown()).toBe('');
  });
});

describe('choose (multi)', () => {
  it('toggles the numbers typed, separated by commas or spaces, and shows the list again', async () => {
    const s = session();
    s.type('1, 3\n\n');
    expect(await s.prompter.choose('add packs', PACKS, { multi: true })).toEqual(['ai']);
    expect(s.shown()).toContain('  [x] 1) developer\n  [x] 2) ai\n  [x] 3) legal\n');
    expect(s.shown()).toContain('  [ ] 1) developer\n  [x] 2) ai\n  [ ] 3) legal\n');
  });

  it('`n` clears, `a` selects all, and a number typed again toggles back', async () => {
    const s = session();
    s.type('N\n2\n\n');
    expect(await s.prompter.choose('add packs', PACKS, { multi: true })).toEqual(['ai']);
    const again = session();
    again.type('n\nA\n2\n2 3\n\n');
    expect(await again.prompter.choose('add packs', PACKS, { multi: true })).toEqual(['dev', 'ai']);
  });

  it('changes nothing when any number on the line is outside the list', async () => {
    const s = session();
    s.type('1,9\n\n');
    expect(await s.prompter.choose('add packs', PACKS, { multi: true })).toEqual(['dev', 'ai', 'legal']);
    expect(s.shown()).toContain('enter numbers between 1 and 3\n');
  });

  // Catches: `1-3` was read as `1` (parseInt stops at the dash), so a range
  // unticked one pack and left the other two selected, to be installed.
  it('does not read a range or a decimal as its first number', async () => {
    const s = session();
    s.type('1-3\n2.5\n\n');
    expect(await s.prompter.choose('add packs', PACKS, { multi: true })).toEqual(['dev', 'ai', 'legal']);
    expect(s.shown().match(/enter numbers between 1 and 3\n/g)).toHaveLength(2);
  });
});

describe('input that arrives early, or ends', () => {
  it('keeps answers typed ahead of their questions, in order', async () => {
    const s = session();
    s.type('Vercel\ny\n2\n');
    expect(await s.prompter.ask('canonical?')).toBe('Vercel');
    expect(await s.prompter.confirm('add it?')).toBe(true);
    expect(await s.prompter.choose('which pack?', PACKS)).toEqual(['ai']);
  });

  it('rejects with PromptClosedError when the input ends before an answer', async () => {
    const s = session();
    const answer = s.prompter.confirm('add it?');
    s.eof();
    await expect(answer).rejects.toBeInstanceOf(PromptClosedError);
    // Every later question fails the same way instead of waiting forever.
    await expect(s.prompter.ask('canonical?')).rejects.toBeInstanceOf(PromptClosedError);
    await expect(s.prompter.choose('which pack?', PACKS)).rejects.toBeInstanceOf(PromptClosedError);
  });

  it('answers from a pipe that has already ended, then reports the end', async () => {
    const s = session();
    s.type('y\nlast answer');
    s.eof();
    expect(await s.prompter.confirm('add it?')).toBe(true);
    // A last line with no newline is still an answer.
    expect(await s.prompter.ask('note?')).toBe('last answer');
    await expect(s.prompter.ask('more?')).rejects.toBeInstanceOf(PromptClosedError);
  });

  it('close() fails a question that is waiting, and any asked after it', async () => {
    const s = session();
    const waiting = s.prompter.ask('canonical?');
    s.prompter.close();
    await expect(waiting).rejects.toBeInstanceOf(PromptClosedError);
    await expect(s.prompter.confirm('add it?')).rejects.toBeInstanceOf(PromptClosedError);
    // Closing twice is harmless: commands close in a finally block.
    expect(() => s.prompter.close()).not.toThrow();
  });
});

describe('onlyStdoutRedirected', () => {
  it('is true only for a terminal stdin with a redirected stdout', () => {
    expect(onlyStdoutRedirected({ stdin: { isTTY: true }, stdout: {} })).toBe(true);
    expect(onlyStdoutRedirected({ stdin: { isTTY: true }, stdout: { isTTY: true } })).toBe(false);
    expect(onlyStdoutRedirected({ stdin: {}, stdout: {} })).toBe(false);
    expect(onlyStdoutRedirected({ stdin: {}, stdout: { isTTY: true } })).toBe(false);
  });
});
