/**
 * Commander helpers and the JSON error document that --help and usage errors
 * need. No import from the core: `lexicon --help` loads this file, and loading
 * the core (zod, yaml, the matcher) is what made help slow.
 */
import { InvalidArgumentError } from 'commander';
import type { Command } from 'commander';
import { formatJson } from '../util/text.js';

/**
 * Where a command writes. Handlers take one instead of touching `process`
 * directly, so a test can run a command and read back exactly what it printed.
 */
export interface IO {
  stdout(s: string): void;
  stderr(s: string): void;
}

export const processIO: IO = {
  stdout: (s) => {
    process.stdout.write(s);
  },
  stderr: (s) => {
    process.stderr.write(s);
  },
};

/** Write one line to stdout. `line(io)` writes a blank one. */
export function line(io: IO, s = ''): void {
  io.stdout(`${s}\n`);
}

/** Write `value` to stdout as one formatted JSON document (`formatJson`). */
export function printJson(io: IO, value: unknown): void {
  io.stdout(formatJson(value));
}

/**
 * The stdout document of a `--json` command that failed: `{ ok: false, error,
 * nextStep }`. The process exit code is in exit-codes.ts. `nextStep` is always there: the
 * caller's, else DEFAULT_NEXT_STEP.
 */
export interface JsonError {
  ok: false;
  error: string;
  nextStep: string;
}

/** The `nextStep` of a failure that has no more specific one. */
export const DEFAULT_NEXT_STEP = 'fix what error names, then run the command again (its --help lists the flags)';

export function jsonError(error: string, nextStep?: string): JsonError {
  return { ok: false, error, nextStep: nextStep || DEFAULT_NEXT_STEP };
}

/** Print `jsonError(error, nextStep)` on stdout. */
export function printJsonError(io: IO, error: string, nextStep?: string): void {
  printJson(io, jsonError(error, nextStep));
}

/**
 * Whether a command line asked for `--json`: the flag appears before any `--`
 * (after it, `--json` is text for `normalize`, not a flag). `flags` are the
 * spellings that ask for JSON on that command: `--json`, plus `--full` where
 * it implies --json (`list`, `harvest`).
 */
export function argvRequestsJson(args: readonly string[], flags: readonly string[] = ['--json']): boolean {
  const end = args.indexOf('--');
  const before = end === -1 ? args : args.slice(0, end);
  return flags.some((flag) => before.includes(flag));
}

/**
 * A refusal raised before a command runs (see `cwdOptionProblem`): the CLI
 * reports it through `refuse`, so it gets the `lexicon:` lines and, under
 * --json, `{ ok: false, error, nextStep }`.
 */
export class CliRefusal extends Error {
  constructor(message: string, readonly nextStep?: string) {
    super(message);
    this.name = 'CliRefusal';
  }
}

/**
 * The flags that ask `cmd` for a JSON document: `--json`, and `--full` on a
 * command that defines it (`list --full` and `harvest --full` imply --json).
 */
export function jsonFlagsOf(cmd: { options: readonly { long?: string }[] } | undefined): string[] {
  return cmd?.options.some((o) => o.long === '--full') ? ['--json', '--full'] : ['--json'];
}

/** `lexicon pack add` for the `add` subcommand of `pack`. */
export function commandPath(cmd: Command): string {
  const names: string[] = [];
  for (let c: Command | null = cmd; c; c = c.parent) names.unshift(c.name());
  return names.join(' ');
}

/** Whether a command's parsed options ask for JSON: `--json`, or `--full`, which implies it. */
export function optsRequestJson(opts: { json?: unknown; full?: unknown } | undefined): boolean {
  return opts?.json === true || opts?.full === true;
}

/**
 * The `--json` document for a commander usage error (an unknown option or
 * command, a missing argument, an invalid option value): commander's message
 * without its `error: ` prefix, and the `--help` command of the command that
 * rejected the line (`lexicon pack add`, or just `lexicon`) as `nextStep`.
 */
export function usageErrorJson(message: string, commandPath: string): JsonError {
  const error = message.replace(/^error:\s*/, '').trim() || 'invalid command line';
  return jsonError(error, `see the usage: ${commandPath} --help`);
}

/**
 * Names a first-time user tries that are not lexicon commands, mapped to the
 * command that does that job. commander's own suggestion goes by spelling
 * alone, so `status` got `stats` (term counts) instead of `doctor`.
 */
const OTHER_COMMAND_NAMES: Readonly<Record<string, string>> = {
  status: 'Did you mean doctor? It checks the setup; stats counts terms and hits',
  check: 'Did you mean doctor? It checks the lexicon files and the agent integration',
  version: 'the version is: lexicon --version',
  config: 'lexicon path prints where the lexicon files are; lexicon edit opens the global one',
  show: 'Did you mean list? It prints the terms',
  delete: 'Did you mean remove? e.g. lexicon remove "Ashlr.AI"',
  alias: 'there is no alias command: add one with lexicon add <canonical> <alias>, drop one with lexicon remove <canonical> --alias <alias>',
  unalias: 'drop an alias with lexicon remove <canonical> --alias <alias>',
  match: 'Did you mean normalize? It rewrites text with your terms, e.g. lexicon normalize "ping ashler"',
  rewrite: 'Did you mean normalize? It rewrites text with your terms, e.g. lexicon normalize "ping ashler"',
  ls: 'Did you mean list? It prints the terms',
  rm: 'Did you mean remove? e.g. lexicon remove "Ashlr.AI"',
  get: 'Did you mean list? lexicon list --query <text> finds a term by its canonical or an alias',
  find: 'Did you mean list? lexicon list --query <text> finds a term by its canonical or an alias',
  search: 'Did you mean list? lexicon list --query <text> finds a term; lexicon pack search <query> searches community packs',
  test: 'Did you mean normalize? It shows what your terms rewrite, e.g. lexicon normalize "ping ashler" --diff',
  new: 'Did you mean add? e.g. lexicon add "Ashlr.AI" Ashler Ashlar',
  create: 'Did you mean add? e.g. lexicon add "Ashlr.AI" Ashler Ashlar',
  update: 'Did you mean add? It merges aliases into an existing term, e.g. lexicon add "Ashlr.AI" Ashler; lexicon pack update refreshes community packs',
  rename: 'there is no rename: add the new spelling with lexicon add "<new>" <alias...>, then drop the old term with lexicon remove "<old>"',
  undo: 'there is no undo: re-add a removed term with lexicon add "<canonical>" <alias...>; lexicon edit opens the file so you can fix it by hand',
  restore: 'there is no restore: re-add a removed term with lexicon add "<canonical>" <alias...>, or re-import a backup with lexicon import <file>',
  history: 'there is no history command: lexicon stats shows hits and unused terms; lexicon suggest reads your voice history',
  backup: 'Did you mean export? e.g. lexicon export json --out lexicon-backup.json; lexicon import <file> brings it back',
  sync: 'there is no sync: lexicon export <format> writes the terms for another tool, lexicon import <file> reads them in',
  diff: 'Did you mean normalize --diff? It shows what your terms rewrite, e.g. lexicon normalize "ping ashler" --diff',
  merge: 'terms merge on their own: lexicon add "<canonical>" <alias> folds an alias into an existing term; lexicon import <file> merges a whole dictionary',
  category: 'a category is set when you add a term: lexicon add "<canonical>" <alias> --category brand (brand, person, product, acronym, identifier, place or other); lexicon list --category <name> filters by it',
  apply: 'there is no apply command: lexicon normalize "<text>" rewrites text; lexicon pending accept <id> applies a queued correction',
  explain: 'Did you mean normalize --diff? It shows which term rewrote what, e.g. lexicon normalize "ping ashler" --diff; lexicon stats shows which terms fire',
  replace: 'Did you mean normalize? It rewrites text with your terms, e.g. lexicon normalize "ping ashler"',
  fix: 'Did you mean doctor --fix? lexicon doctor --fix previews the safe repairs, add --apply to make them',
  repair: 'Did you mean doctor --fix? lexicon doctor --fix previews the safe repairs, add --apply to make them',
  clipboard: 'the clipboard watcher is lexicon daemon (lexicon daemon --once corrects the clipboard one time)',
  watch: 'the clipboard watcher is lexicon daemon (lexicon daemon --once corrects the clipboard one time)',
  start: 'there is no start command: lexicon voice records and transcribes, lexicon daemon watches the clipboard, lexicon serve runs the local API',
  stop: 'there is no stop command: end lexicon voice --toggle with a second lexicon voice --toggle, or stop a daemon or server with Ctrl-C in its terminal',
  record: 'Did you mean voice? lexicon voice records the microphone and corrects the transcript',
  dictate: 'Did you mean voice? lexicon voice records the microphone and corrects the transcript',
  transcribe: 'Did you mean voice? lexicon voice records the microphone and corrects the transcript',
  upgrade: 'there is no upgrade command: update the package with npm install -g @ashlr/lexicon@latest; lexicon pack update refreshes community packs',
  reset: 'there is no reset: lexicon edit opens the lexicon file to change it by hand; lexicon remove "<canonical>" drops one term',
  packs: 'Did you mean pack? lexicon pack list shows the starter packs',
};

/**
 * Verbs tried on `lexicon pack` that are another tool's word for one of its
 * subcommands (`pack install developer`), mapped to the subcommand.
 */
const PACK_VERBS: Readonly<Record<string, string>> = {
  install: 'add',
  get: 'add',
  uninstall: 'remove',
  delete: 'remove',
  info: 'show',
  view: 'show',
  ls: 'list',
  find: 'search',
};

/** The hint for `lexicon pack <verb>` when `verb` is another word for a pack subcommand. */
export function packVerbHint(verb: string): string | undefined {
  const sub = Object.hasOwn(PACK_VERBS, verb) ? PACK_VERBS[verb] : undefined;
  return sub === undefined ? undefined : `Did you mean lexicon pack ${sub}? e.g. lexicon pack ${sub}${sub === 'list' ? '' : sub === 'search' ? ' <query>' : ' developer'}`;
}

/** Borrowed verbs for subcommand groups other than `pack`. */
const SUBCOMMAND_VERBS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  pending: {
    ls: 'Did you mean lexicon pending list?',
    show: 'Did you mean lexicon pending list?',
    rm: 'Did you mean lexicon pending reject? e.g. lexicon pending reject <id>',
    delete: 'Did you mean lexicon pending reject? e.g. lexicon pending reject <id>',
    drop: 'Did you mean lexicon pending reject? e.g. lexicon pending reject <id>',
  },
  voice: {
    start: 'Did you mean lexicon voice? It starts recording right away and stops on Enter or after --seconds <n>',
    record: 'Did you mean lexicon voice? It starts recording right away and stops on Enter or after --seconds <n>',
    stop: 'Did you mean lexicon voice --toggle? Run it once to start recording and again to stop and transcribe',
    toggle: 'Did you mean lexicon voice --toggle?',
    status: 'Did you mean lexicon voice --status?',
    devices: 'Did you mean lexicon voice --list-devices?',
    models: 'Did you mean lexicon voice --model <name>? A name like base.en or small.en downloads on first use',
    download: 'Did you mean lexicon voice --model <name>? A name like base.en or small.en downloads on first use',
  },
  daemon: {
    start: 'Did you mean lexicon daemon? It watches the clipboard until you press Ctrl-C',
    watch: 'Did you mean lexicon daemon? It watches the clipboard until you press Ctrl-C',
    stop: 'press Ctrl-C in the terminal running lexicon daemon to stop it',
    status: 'Did you mean lexicon daemon --which? It prints the detected clipboard backend',
    once: 'Did you mean lexicon daemon --once?',
  },
  serve: {
    start: 'Did you mean lexicon serve? It starts the local API until you press Ctrl-C',
    stop: 'press Ctrl-C in the terminal running lexicon serve; a login service is removed with lexicon serve --uninstall',
    status: 'Did you mean lexicon serve --status?',
    install: 'Did you mean lexicon serve --install?',
    uninstall: 'Did you mean lexicon serve --uninstall?',
    pair: 'Did you mean lexicon serve --pair?',
    show: 'Did you mean lexicon serve --show?',
    token: 'Did you mean lexicon serve --show? It prints the URL and bearer token',
  },
  doctor: {
    fix: 'Did you mean lexicon doctor --fix? It previews the safe repairs; add --apply to make them',
    repair: 'Did you mean lexicon doctor --fix? It previews the safe repairs; add --apply to make them',
    apply: 'Did you mean lexicon doctor --fix --apply?',
  },
  terms: {
    ls: 'Did you mean lexicon terms? Running lexicon terms with no subcommand lists the terms',
    list: 'Did you mean lexicon terms? Running lexicon terms with no subcommand lists the terms',
    show: 'Did you mean lexicon terms? Running lexicon terms with no subcommand lists the terms',
    new: 'Did you mean lexicon terms add? e.g. lexicon terms add "Ashlr.AI" --heard Ashler',
    create: 'Did you mean lexicon terms add? e.g. lexicon terms add "Ashlr.AI" --heard Ashler',
    rm: 'to remove a term, run: lexicon remove "Ashlr.AI"',
    delete: 'to remove a term, run: lexicon remove "Ashlr.AI"',
    remove: 'to remove a term, run: lexicon remove "Ashlr.AI"',
  },
};

/** The hint for `<command> <verb>` when `verb` is another tool's name for one of its subcommands. */
export function subcommandVerbHint(command: string, verb: string): string | undefined {
  if (command === 'pack') return packVerbHint(verb);
  const table = Object.hasOwn(SUBCOMMAND_VERBS, command) ? SUBCOMMAND_VERBS[command] : undefined;
  return table && Object.hasOwn(table, verb) ? table[verb] : undefined;
}

/** Sample value for a command's positional argument when a user passes it as `--<arg>`. */
const ARG_EXAMPLES: Readonly<Record<string, string>> = {
  format: 'wispr',
  canonical: '"Ashlr.AI"',
  aliases: '"Ashlr.AI" Ashler Ashlar',
  file: './terms.csv',
  client: 'cursor',
  name: 'developer',
  query: 'cardiology',
  path: './.lexicon.yaml',
  dir: '.',
};

/** Example invocation for a positional argument mistakenly passed as `--<arg>`. */
export function positionalArgExample(where: string, argName: string): string | undefined {
  const sample = Object.hasOwn(ARG_EXAMPLES, argName) ? ARG_EXAMPLES[argName] : undefined;
  return sample === undefined ? undefined : `${where} ${sample}`;
}

/**
 * The hint for an unknown command `name` that is another tool's name for a
 * lexicon command (`status`, `version`, `config`), or undefined to keep
 * commander's spelling suggestion.
 */
export function unknownCommandHint(name: string): string | undefined {
  return Object.hasOwn(OTHER_COMMAND_NAMES, name) ? OTHER_COMMAND_NAMES[name] : undefined;
}

/**
 * A commander option parser for a positive integer flag. A refused value
 * throws InvalidArgumentError, so commander names the option (`option
 * '--limit <n>' argument '0' is invalid.`), followed by an example of a good
 * one for that flag (`expected a positive integer, e.g. --limit 50`). Only a
 * string of digits (surrounding spaces aside) is taken, so `5abc` and `1.5`
 * are refused rather than read as 5 and 1.
 */
export function positiveIntOption(flag: string, example: number, max?: number): (value: string) => number {
  return (value: string): number => {
    const n = wholeNumber(value);
    if (n === undefined || n <= 0) throw new InvalidArgumentError(`expected a positive integer, e.g. ${flag} ${example}`);
    if (max !== undefined && n > max) throw new InvalidArgumentError(`expected a positive integer of at most ${max}, e.g. ${flag} ${example}`);
    return n;
  };
}

/** Like positiveIntOption, but 0 is allowed (an `--offset` that starts at the first item). */
export function nonNegativeIntOption(flag: string, example: number): (value: string) => number {
  return (value: string): number => {
    const n = wholeNumber(value);
    if (n === undefined) throw new InvalidArgumentError(`expected a whole number (0 or more), e.g. ${flag} ${example}`);
    return n;
  };
}

/**
 * An integer option handed to a handler directly (commander already parsed
 * `--limit` with positiveIntOption). A string takes the same digits-only rule
 * (wholeNumber): parseInt read `5abc` as 5. Zero is refused as
 * positiveIntOption refuses it: a direct `limit: 0` csv export wrote nothing
 * and then said the lexicon had no rows.
 */
export function parseIntOption(value: string | number | undefined, flag: string, max?: number): number | undefined {
  if (value === undefined) return undefined;
  const n = typeof value === 'number' ? value : wholeNumber(value);
  if (n === undefined || !Number.isSafeInteger(n) || n <= 0) throw new CliRefusal(`${flag} must be a positive integer`, `pass a whole number of 1 or more, e.g. ${flag} 50`);
  if (max !== undefined && n > max) throw new CliRefusal(`${flag} must be at most ${max}`, `pass a whole number from 1 to ${max}, e.g. ${flag} ${Math.min(50, max)}`);
  return n;
}

/** An `--offset`: like parseIntOption, but 0 (the first term) is allowed. */
export function parseOffsetOption(value: string | number | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const n = typeof value === 'number' ? value : wholeNumber(value);
  if (n === undefined || !Number.isSafeInteger(n) || n < 0) throw new CliRefusal(`${flag} must be a whole number (0 or more)`, `pass 0 to start at the first item, or a count to skip, e.g. ${flag} 50`);
  return n;
}

/**
 * A string of digits (surrounding spaces aside) as a safe integer, else
 * undefined. The rule positiveIntOption and the handlers' own integer options
 * share: parseInt read `5abc` as 5 and `1.5` as 1.
 */
export function wholeNumber(value: string): number | undefined {
  const text = value.trim();
  if (!/^[0-9]+$/.test(text)) return undefined;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * After a missing-argument error, print `example`; after any other usage
 * error (an unknown option, say), only where the usage is. An example of the
 * right call does not answer `unknown option '--bogus'`.
 */
export function exampleAfterMissingArgument(cmd: Command, example: string): Command {
  const usage = `(use ${commandPath(cmd)} --help for usage)`;
  const error = cmd.error.bind(cmd);
  cmd.error = (message, errorOptions) => {
    cmd.showHelpAfterError(errorOptions?.code === 'commander.missingArgument' ? example : usage);
    return error(message, errorOptions);
  };
  return cmd;
}

/** A TCP port for `lexicon serve --port`, 0 meaning "pick a free port". */
export function parsePort(value: string): number {
  const n = Number.parseInt(value, 10);
  if (!Number.isInteger(n) || n < 0 || n > 65535 || String(n) !== value.trim()) {
    throw new InvalidArgumentError('expected a port between 0 and 65535 (0 picks a free port), e.g. --port 41733');
  }
  return n;
}
