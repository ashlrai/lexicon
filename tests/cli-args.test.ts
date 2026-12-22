import { describe, expect, it } from 'vitest';
import { Command, InvalidArgumentError } from 'commander';
import {
  argvRequestsJson,
  CliRefusal,
  commandPath,
  line,
  packVerbHint,
  positionalArgExample,
  subcommandVerbHint,
  DEFAULT_NEXT_STEP,
  exampleAfterMissingArgument,
  jsonError,
  jsonFlagsOf,
  nonNegativeIntOption,
  optsRequestJson,
  parsePort,
  positiveIntOption,
  printJsonError,
  unknownCommandHint,
  usageErrorJson,
  wholeNumber,
} from '../src/cli/args.js';

describe('wholeNumber', () => {
  it('takes only digit strings, ignoring surrounding spaces', () => {
    expect(wholeNumber('42')).toBe(42);
    expect(wholeNumber('  7 ')).toBe(7);
    expect(wholeNumber('0')).toBe(0);
  });
  it('refuses what parseInt would half-read', () => {
    for (const bad of ['5abc', '1.5', '-1', '', ' ', '1e3', '0x10', '+4']) expect(wholeNumber(bad)).toBeUndefined();
  });
  it('refuses integers beyond the safe range', () => {
    expect(wholeNumber('9007199254740993')).toBeUndefined();
  });
});

describe('positiveIntOption / nonNegativeIntOption', () => {
  it('positive: accepts 1+, refuses 0 and junk with an example of a good value', () => {
    const parse = positiveIntOption('--limit', 50);
    expect(parse('3')).toBe(3);
    expect(() => parse('0')).toThrow(InvalidArgumentError);
    expect(() => parse('5abc')).toThrow('e.g. --limit 50');
  });
  it('positive: enforces the max and names it', () => {
    const parse = positiveIntOption('--limit', 50, 100);
    expect(parse('100')).toBe(100);
    expect(() => parse('101')).toThrow('at most 100');
  });
  it('non-negative: allows 0 and refuses negatives and decimals', () => {
    const parse = nonNegativeIntOption('--offset', 10);
    expect(parse('0')).toBe(0);
    expect(() => parse('-1')).toThrow('e.g. --offset 10');
    expect(() => parse('1.5')).toThrow(InvalidArgumentError);
  });
});

describe('parsePort', () => {
  it('accepts 0 through 65535', () => {
    expect(parsePort('0')).toBe(0);
    expect(parsePort('41733')).toBe(41733);
    expect(parsePort(' 65535 ')).toBe(65535);
  });
  it('refuses out-of-range and non-canonical values', () => {
    for (const bad of ['65536', '-1', '80abc', '1.5', '', '08']) expect(() => parsePort(bad)).toThrow(InvalidArgumentError);
  });
});

describe('JSON error documents', () => {
  it('always carries a nextStep, defaulting when none or empty', () => {
    expect(jsonError('boom')).toEqual({ ok: false, error: 'boom', nextStep: DEFAULT_NEXT_STEP });
    expect(jsonError('boom', '')).toMatchObject({ nextStep: DEFAULT_NEXT_STEP });
    expect(jsonError('boom', 'try x').nextStep).toBe('try x');
  });
  it('printJsonError writes one parseable document to stdout only', () => {
    const out: string[] = [];
    const err: string[] = [];
    printJsonError({ stdout: (s) => out.push(s), stderr: (s) => err.push(s) }, 'bad', 'fix it');
    expect(err).toEqual([]);
    expect(JSON.parse(out.join(''))).toEqual({ ok: false, error: 'bad', nextStep: 'fix it' });
    expect(out.join('').endsWith('\n')).toBe(true);
  });
  it('usageErrorJson strips commander prefix and points at the failing command help', () => {
    expect(usageErrorJson("error: unknown option '--bogus'", 'lexicon pack add')).toEqual({
      ok: false,
      error: "unknown option '--bogus'",
      nextStep: 'see the usage: lexicon pack add --help',
    });
    expect(usageErrorJson('error: ', 'lexicon').error).toBe('invalid command line');
  });
});

describe('asking for JSON', () => {
  it('argvRequestsJson ignores --json after a bare --', () => {
    expect(argvRequestsJson(['list', '--json'])).toBe(true);
    expect(argvRequestsJson(['normalize', '--', '--json'])).toBe(false);
    expect(argvRequestsJson(['list', '--full'], ['--json', '--full'])).toBe(true);
    expect(argvRequestsJson(['list'])).toBe(false);
  });
  it('--full implies JSON only on commands that define it', () => {
    expect(jsonFlagsOf({ options: [{ long: '--json' }, { long: '--full' }] })).toEqual(['--json', '--full']);
    expect(jsonFlagsOf({ options: [{ long: '--json' }] })).toEqual(['--json']);
    expect(jsonFlagsOf(undefined)).toEqual(['--json']);
    expect(optsRequestJson({ full: true })).toBe(true);
    expect(optsRequestJson({ json: 'yes' })).toBe(false);
    expect(optsRequestJson(undefined)).toBe(false);
  });
});

describe('unknownCommandHint', () => {
  it('maps other tools command names to the lexicon command', () => {
    expect(unknownCommandHint('status')).toContain('doctor');
    expect(unknownCommandHint('delete')).toContain('remove');
    expect(unknownCommandHint('alias')).toContain('lexicon add <canonical> <alias>');
    expect(unknownCommandHint('unalias')).toContain('--alias');
    expect(unknownCommandHint('match')).toContain('normalize');
    expect(unknownCommandHint('ls')).toContain('list');
  });
  it('points guessed undo, backup and rename words at the command that does the job', () => {
    expect(unknownCommandHint('undo')).toContain('lexicon add');
    expect(unknownCommandHint('restore')).toContain('lexicon import');
    expect(unknownCommandHint('backup')).toContain('lexicon export json');
    expect(unknownCommandHint('rename')).toContain('lexicon remove');
    expect(unknownCommandHint('diff')).toContain('normalize --diff');
    expect(unknownCommandHint('category')).toContain('--category brand');
    for (const word of ['history', 'sync', 'merge', 'apply']) expect(unknownCommandHint(word)).toMatch(/^(there is no|terms merge)/);
  });
  it('points guessed job words at the command that does the job', () => {
    expect(unknownCommandHint('explain')).toContain('normalize --diff');
    expect(unknownCommandHint('fix')).toContain('doctor --fix');
    expect(unknownCommandHint('clipboard')).toContain('lexicon daemon');
    expect(unknownCommandHint('watch')).toContain('lexicon daemon --once');
    for (const word of ['record', 'dictate', 'transcribe']) expect(unknownCommandHint(word)).toContain('lexicon voice');
    expect(unknownCommandHint('stop')).toContain('voice --toggle');
    expect(unknownCommandHint('upgrade')).toContain('npm install -g @ashlr/lexicon@latest');
    expect(unknownCommandHint('packs')).toContain('lexicon pack list');
  });
  it('is undefined for anything else, including Object.prototype names', () => {
    expect(unknownCommandHint('lisst')).toBeUndefined();
    expect(unknownCommandHint('constructor')).toBeUndefined();
    expect(unknownCommandHint('__proto__')).toBeUndefined();
  });
});

describe('exampleAfterMissingArgument', () => {
  function run(argv: string[]): string {
    let err = '';
    const root = new Command('lexicon').exitOverride().configureOutput({ writeErr: (s) => (err += s), writeOut: () => {} });
    const sub = root.command('remove').argument('<term>').action(() => {});
    sub.exitOverride().configureOutput({ writeErr: (s) => (err += s), writeOut: () => {} });
    exampleAfterMissingArgument(sub, 'e.g. lexicon remove "Ashlr.AI"');
    try {
      root.parse(argv, { from: 'user' });
    } catch {
      /* exitOverride throws */
    }
    return err;
  }
  it('shows the example after a missing argument', () => {
    expect(run(['remove'])).toContain('e.g. lexicon remove "Ashlr.AI"');
  });
  it('shows only where the usage is after any other usage error', () => {
    const err = run(['remove', 'x', '--bogus']);
    expect(err).toContain('(use lexicon remove --help for usage)');
    expect(err).not.toContain('e.g. lexicon remove');
  });
});

describe('borrowed-verb hints', () => {
  it('packVerbHint maps other tools verbs to the pack subcommand with a runnable example', () => {
    expect(packVerbHint('install')).toBe('Did you mean lexicon pack add? e.g. lexicon pack add developer');
    expect(packVerbHint('uninstall')).toBe('Did you mean lexicon pack remove? e.g. lexicon pack remove developer');
    expect(packVerbHint('info')).toContain('lexicon pack show developer');
    expect(packVerbHint('ls')).toBe('Did you mean lexicon pack list? e.g. lexicon pack list');
    expect(packVerbHint('find')).toBe('Did you mean lexicon pack search? e.g. lexicon pack search <query>');
  });

  it('packVerbHint is undefined for real subcommands, unknown words and Object.prototype names', () => {
    for (const verb of ['add', 'list', 'nonsense', 'constructor', 'toString', '__proto__']) expect(packVerbHint(verb)).toBeUndefined();
  });

  it('subcommandVerbHint routes pack to packVerbHint and reads the pending and terms tables', () => {
    expect(subcommandVerbHint('pack', 'install')).toBe(packVerbHint('install'));
    expect(subcommandVerbHint('pending', 'rm')).toContain('lexicon pending reject');
    expect(subcommandVerbHint('terms', 'new')).toContain('lexicon terms add');
    expect(subcommandVerbHint('terms', 'remove')).toContain('lexicon remove');
  });

  it('subcommandVerbHint maps a verb tried on voice, daemon, serve or doctor to the flag that does it', () => {
    expect(subcommandVerbHint('voice', 'start')).toContain('stops on Enter');
    expect(subcommandVerbHint('voice', 'stop')).toContain('--toggle');
    expect(subcommandVerbHint('voice', 'status')).toContain('--status');
    expect(subcommandVerbHint('voice', 'models')).toContain('--model <name>');
    expect(subcommandVerbHint('daemon', 'once')).toContain('--once');
    expect(subcommandVerbHint('serve', 'token')).toContain('--show');
    expect(subcommandVerbHint('serve', 'stop')).toContain('--uninstall');
    expect(subcommandVerbHint('doctor', 'fix')).toContain('--fix');
    expect(subcommandVerbHint('doctor', 'constructor')).toBeUndefined();
  });

  it('subcommandVerbHint is undefined for an unknown command or verb, never a prototype member', () => {
    expect(subcommandVerbHint('pending', 'approve')).toBeUndefined();
    expect(subcommandVerbHint('list', 'ls')).toBeUndefined();
    for (const bad of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(subcommandVerbHint(bad, 'ls')).toBeUndefined();
      expect(subcommandVerbHint('terms', bad)).toBeUndefined();
    }
  });

  it('positionalArgExample shows the call a user meant when they typed the argument as a flag', () => {
    expect(positionalArgExample('lexicon pack add', 'name')).toBe('lexicon pack add developer');
    expect(positionalArgExample('lexicon import', 'file')).toBe('lexicon import ./terms.csv');
    expect(positionalArgExample('lexicon add', 'canonical')).toBe('lexicon add "Ashlr.AI"');
    expect(positionalArgExample('lexicon add', 'bogus')).toBeUndefined();
    expect(positionalArgExample('lexicon add', 'constructor')).toBeUndefined();
  });
});

describe('command line helpers', () => {
  it('commandPath names a subcommand with its parents', () => {
    const root = new Command('lexicon');
    const pack = root.command('pack');
    const add = pack.command('add');
    expect(commandPath(root)).toBe('lexicon');
    expect(commandPath(add)).toBe('lexicon pack add');
  });

  it('line writes exactly one newline-terminated line, or a blank one', () => {
    let out = '';
    const io = { stdout: (s: string) => { out += s; }, stderr: () => { throw new Error('stderr'); } };
    line(io, 'hello');
    line(io);
    expect(out).toBe('hello\n\n');
  });

  it('CliRefusal carries its next step and is a named Error', () => {
    const r = new CliRefusal('nope', 'do this');
    expect(r).toBeInstanceOf(Error);
    expect(r.name).toBe('CliRefusal');
    expect(r.nextStep).toBe('do this');
    expect(new CliRefusal('nope').nextStep).toBeUndefined();
  });

  it('jsonFlagsOf adds --full only for a command that defines it', () => {
    expect(jsonFlagsOf(undefined)).toEqual(['--json']);
    expect(jsonFlagsOf({ options: [{ long: '--json' }] })).toEqual(['--json']);
    expect(jsonFlagsOf({ options: [{ long: '--json' }, { long: '--full' }] })).toEqual(['--json', '--full']);
  });
});
