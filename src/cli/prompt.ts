/**
 * A tiny interactive prompt helper over node:readline. No dependencies, no
 * ANSI beyond bold/dim (and only when the output is a terminal). The CLI
 * commands that walk the user through candidates or terms take a `Prompter`
 * so tests can script the answers instead of driving a pty.
 */
import type { Interface } from 'node:readline';
import { TERM_CATEGORIES } from '../core/types.js';
import type { TermCategory } from '../core/types.js';
import { parseCategoryLoose, styler } from './io.js';
import { nodeReadline } from '../util/builtins.js';

export interface PromptChoice<T> {
  label: string;
  value: T;
}

export interface Prompter {
  /** Ask a free-text question. Enter with no input returns `opts.default` (or ''). */
  ask(question: string, opts?: { default?: string }): Promise<string>;
  /** Yes/no question; Enter returns `def` (default false). */
  confirm(question: string, def?: boolean): Promise<boolean>;
  /**
   * Pick from a numbered list. Single choice: a number (Enter = the first).
   * Multi choice: every item starts selected; the user types numbers to
   * toggle, `a` (all), `n` (none), and Enter to accept.
   */
  choose<T>(question: string, choices: PromptChoice<T>[], opts?: { multi?: boolean }): Promise<T[]>;
  close(): void;
}

export interface PrompterIO {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

/** Thrown by a prompter when its input closes (EOF, ctrl-D) before an answer arrives. */
export class PromptClosedError extends Error {
  constructor() {
    super('input closed before the prompt was answered');
    this.name = 'PromptClosedError';
  }
}

function outputIsTTY(output: NodeJS.WritableStream | undefined): boolean {
  return Boolean((output as { isTTY?: boolean } | undefined)?.isTTY);
}

/** True when both stdin and stdout are terminals, i.e. a human can answer prompts. */
export function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/**
 * True when stdin is a terminal but stdout is not (`lexicon setup | tee log`,
 * `> file`): a person is there to answer, but isInteractive() is false, so a
 * command that takes the defaults must say that stdout is why. Prompts stay
 * off then: progress goes to stdout, and questions on stderr would arrive
 * without the lines they refer to.
 */
export function onlyStdoutRedirected(streams: { stdin: { isTTY?: boolean }; stdout: { isTTY?: boolean } } = process): boolean {
  return Boolean(streams.stdin.isTTY) && !streams.stdout.isTTY;
}

/** Split `a, b,c` into trimmed, non-empty, case-insensitively deduped items. */
export function splitList(input: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input.split(',')) {
    const v = raw.trim();
    if (!v) continue;
    const key = v.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}

/**
 * Ask for a single-key answer from `keys` (first character of the line,
 * case-insensitive). Repeats until a listed key is given; an empty line
 * returns `def` when provided. `onUnknown` runs with the trimmed answer
 * before each re-ask, so a caller can say what the keys do: a bare re-ask
 * after `?` or a mistyped key left the user guessing.
 */
export async function askKey(
  prompter: Prompter,
  question: string,
  keys: readonly string[],
  def?: string,
  onUnknown?: (answer: string) => void,
): Promise<string> {
  for (;;) {
    const raw = (await prompter.ask(question)).trim().toLowerCase();
    if (raw === '' && def !== undefined) return def;
    const key = raw.charAt(0);
    if (key && keys.includes(key)) return key;
    onUnknown?.(raw);
  }
}

/**
 * Ask which category a term belongs in, defaulting to `def` on Enter, until a
 * `TermCategory` name comes back; the prompter shows the list each time, so a
 * wrong word is simply asked again. `opts.indent` prefixes the question when
 * it is asked under a numbered item rather than on its own line, and
 * `opts.onUnknown` gets the trimmed answer before each re-ask (review and
 * `import --guided` re-ask silently; `add -i` prints the unknown word).
 */
export async function askCategory(prompter: Prompter, def: TermCategory, opts: { indent?: string; onUnknown?: (answer: string) => void } = {}): Promise<TermCategory> {
  for (;;) {
    const answer = (await prompter.ask(`${opts.indent ?? ''}category (${TERM_CATEGORIES.join('|')})`, { default: def })).trim();
    const category = parseCategoryLoose(answer);
    if (category) return category;
    opts.onUnknown?.(answer);
  }
}

/**
 * The 1-based choice `answer` names in a list of `count`, or undefined for
 * anything but a whole number in range. parseInt read `1-3` as 1 and `2x` as
 * 2, so a range typed into a checklist toggled its first number only and a
 * mistyped answer picked a choice instead of being asked again.
 */
function choiceNumber(answer: string, count: number): number | undefined {
  if (!/^\d+$/.test(answer)) return undefined;
  const n = Number(answer);
  return n >= 1 && n <= count ? n : undefined;
}

export function createPrompter(io: PrompterIO = {}): Prompter {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const { bold, dim } = styler(output);
  let rl: Interface | undefined;
  let closed = false;
  // Lines are buffered rather than read with rl.question(): question() only
  // captures the line typed AFTER it is asked, so type-ahead, a paste of
  // several answers or a chunked pipe would lose lines and hang the next prompt.
  const lines: string[] = [];
  const waiters: { resolve: (line: string) => void; reject: (err: Error) => void }[] = [];

  const ensure = (): Interface => {
    if (!rl) {
      // readline is required on the first prompt, not at import: commands.ts
      // pulls this module in for isInteractive/splitList, so a static import
      // cost every command a builtin (and its streams graph) it never used.
      rl = nodeReadline().createInterface({ input, output, terminal: outputIsTTY(output) });
      rl.on('line', (text) => {
        const waiter = waiters.shift();
        if (waiter) waiter.resolve(text);
        else lines.push(text);
      });
      rl.on('close', () => {
        closed = true;
        for (const waiter of waiters.splice(0)) waiter.reject(new PromptClosedError());
      });
    }
    return rl;
  };

  const readLine = (prompt: string): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      const iface = closed ? undefined : ensure();
      if (lines.length > 0) {
        output.write(prompt);
        resolve(lines.shift() as string);
        return;
      }
      if (!iface) {
        reject(new PromptClosedError());
        return;
      }
      waiters.push({ resolve, reject });
      iface.setPrompt(prompt);
      iface.prompt();
    });

  const write = (s: string): void => {
    output.write(s);
  };

  const ask = async (question: string, opts: { default?: string } = {}): Promise<string> => {
    const hint = opts.default ? dim(` [${opts.default}]`) : '';
    const answer = (await readLine(`${question}${hint} `)).trim();
    return answer === '' && opts.default !== undefined ? opts.default : answer;
  };

  const confirm = async (question: string, def = false): Promise<boolean> => {
    for (;;) {
      const hint = def ? 'Y/n' : 'y/N';
      const answer = (await readLine(`${question} ${dim(`[${hint}]`)} `)).trim().toLowerCase();
      if (answer === '') return def;
      if (answer === 'y' || answer === 'yes') return true;
      if (answer === 'n' || answer === 'no') return false;
    }
  };

  const chooseOne = async <T>(question: string, choices: PromptChoice<T>[]): Promise<T[]> => {
    write(`${bold(question)}\n`);
    choices.forEach((c, i) => write(`  ${i + 1}) ${c.label}\n`));
    for (;;) {
      const answer = (await readLine(`${dim('number')} [1] `)).trim();
      if (answer === '') return [choices[0].value];
      const n = choiceNumber(answer, choices.length);
      if (n !== undefined) return [choices[n - 1].value];
      write(`  enter a number between 1 and ${choices.length}\n`);
    }
  };

  const chooseMany = async <T>(question: string, choices: PromptChoice<T>[]): Promise<T[]> => {
    const selected = choices.map(() => true);
    const render = (): void => {
      write(`${bold(question)}\n`);
      choices.forEach((c, i) => write(`  ${selected[i] ? '[x]' : '[ ]'} ${i + 1}) ${c.label}\n`));
    };
    render();
    for (;;) {
      const answer = (await readLine(`${dim('toggle numbers (e.g. 2,3), a=all, n=none, Enter=done')} `))
        .trim()
        .toLowerCase();
      if (answer === '') break;
      if (answer === 'a') selected.fill(true);
      else if (answer === 'n') selected.fill(false);
      else {
        const typed = answer.split(/[\s,]+/).filter(Boolean);
        const nums = typed.map((s) => choiceNumber(s, choices.length)).filter((n) => n !== undefined);
        // One bad number refuses the whole line: nothing is toggled by half.
        if (nums.length !== typed.length) {
          write(`  enter numbers between 1 and ${choices.length}\n`);
          continue;
        }
        for (const n of nums) selected[n - 1] = !selected[n - 1];
      }
      render();
    }
    return choices.filter((_, i) => selected[i]).map((c) => c.value);
  };

  return {
    ask,
    confirm,
    choose: <T>(question: string, choices: PromptChoice<T>[], opts: { multi?: boolean } = {}): Promise<T[]> => {
      if (choices.length === 0) return Promise.resolve([]);
      return opts.multi ? chooseMany(question, choices) : chooseOne(question, choices);
    },
    close: (): void => {
      closed = true;
      rl?.close();
      rl = undefined;
    },
  };
}
