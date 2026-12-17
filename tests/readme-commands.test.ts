/**
 * Every `lexicon ...` command in a shell block or inline code must name a command the
 * CLI registers and only flags that command (or the program) accepts. The
 * check walks the Commander tree, so a renamed command or dropped flag fails
 * here instead of sending a reader to an error. Positional text in quotes is
 * ignored; running each command for real is left to a manual check.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { buildProgram } from '../src/cli/program.js';
import { makeIO } from './helpers.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const readme = readFileSync(path.join(root, 'README.md'), 'utf8');

/** A `lexicon` mention a line can carry without being checked, like `check-facts:ignore`. */
const IGNORE = 'readme-commands:ignore';

/**
 * The `lexicon` invocations in fenced shell blocks, with quoted text blanked
 * and trailing `# comments` removed. Lines that start with `#` (sample output)
 * are not invocations and are skipped, and so is any line whose mention is
 * prose rather than a command, marked `readme-commands:ignore` on the same line.
 */
export function readmeInvocations(text: string): string[] {
  const found: string[] = [];
  for (const block of text.matchAll(/```(?:bash|sh|shell)\n([\s\S]*?)```/g)) {
    for (const raw of block[1].split('\n')) {
      const line = raw.trim();
      if (!line.startsWith('lexicon ') || line.includes(IGNORE)) continue;
      found.push(line.replace(/"[^"]*"/g, '""').replace(/\s#.*$/, '').trim());
    }
  }
  const prose = text.replace(/```[\s\S]*?```/g, '');
  for (const match of prose.matchAll(/`(lexicon(?:\s+[^`]+)?)`/g)) {
    // The ignore marker sits on the same line, outside the backticks.
    const start = prose.lastIndexOf('\n', match.index) + 1;
    const end = prose.indexOf('\n', match.index);
    if (prose.slice(start, end === -1 ? undefined : end).includes(IGNORE)) continue;
    found.push(match[1]);
  }
  return found;
}

/** The command a line names: descend through subcommands (name or alias) while the next word matches one. */
function resolveCommand(program: Command, words: string[]): { chain: Command[]; rest: string[] } {
  const chain: Command[] = [];
  let scope = program;
  let i = 0;
  for (; i < words.length; i++) {
    const next = scope.commands.find((sub) => sub.name() === words[i] || sub.aliases().includes(words[i]));
    if (!next) break;
    chain.push(next);
    scope = next;
  }
  return { chain, rest: words.slice(i) };
}

const LONG_FLAG = /^--[a-z][a-z0-9-]*/;

/** Why one invocation does not match the CLI, or null when it does. Takes any text, so a fixture can prove it fails. */
export function commandProblem(program: Command, line: string): string | null {
  // A trailing \ on a word is the shell's line continuation, not part of the command name.
  const words = line
    .replace(/^lexicon\b/, '')
    .split(/\s+/)
    .map((word) => word.replace(/\\+$/, ''))
    .filter(Boolean);
  // A bare `lexicon` names the binary; a `<...>` placeholder is notation, as is
  // `help`, which commander answers without registering a command object.
  if (words.length === 0 || words[0] === 'help' || words.some((word) => word.startsWith('<'))) return null;
  const { chain } = resolveCommand(program, words);
  if (chain.length === 0 && !words.every((word) => word.startsWith('-'))) return `no registered command in: ${line}`;
  const leaf = chain.at(-1);
  const next = words[chain.length];
  if (leaf && leaf.commands.length && leaf.registeredArguments.length === 0 && next && !next.startsWith('-')) {
    return `unknown subcommand ${next} in: ${line}`;
  }
  // Flags the program and every command on the chain accept.
  const accepted = new Set<string>(['--help', '-h']);
  for (const cmd of [program, ...chain]) {
    for (const option of cmd.options) {
      if (option.long) accepted.add(option.long);
      if (option.short) accepted.add(option.short);
    }
  }
  const flags = words.filter((w) => LONG_FLAG.test(w) || /^-[a-zA-Z]$/.test(w));
  for (const word of flags) {
    const flag = word.split('=')[0];
    // src/cli/run.ts puts a hidden --json on every command in --json=v1 mode,
    // and answers --ashlr-handshake (with its --json) before commander parses.
    if (word === '--json=v1') continue;
    if (chain.length === 0 && flag === '--ashlr-handshake') continue;
    if (chain.length === 0 && flag === '--json' && words.includes('--ashlr-handshake')) continue;
    if (!accepted.has(flag)) return `${flag} is not an option of ${chain.map((c) => c.name()).join(' ')} (in: ${line})`;
  }
  return null;
}

/**
 * The program as run.ts hands it to commander: `status` is added as a doctor
 * alias after the build (src/cli/run.ts), so the scanned surface matches what
 * a user's shell resolves.
 */
function cliProgram(): Command {
  const program = buildProgram(makeIO());
  program.commands.find((cmd) => cmd.name() === 'doctor')!.alias('status');
  return program;
}

/**
 * Docs whose `lexicon` mentions are deliberately not invocations of shipped
 * commands. Everything else under the root and docs/ is scanned, so a renamed
 * command or dropped flag fails here wherever a doc still tells a reader to
 * run it.
 */
const NOT_COMMAND_DOCS = new Set([
  'CHANGELOG.md', // release history records commands as they were spelled then
  'bench/audio/results.md', // `lexicon store`/`story` are quoted dictated words, not invocations
  'docs/CLI.md', // generated from `lexicon --help`; `npm run docs:cli` regenerates it
  'docs/CONTRACT.md', // module notation: `[--cwd <dir>]`, `--offset/--limit`, signatures split with a trailing \
  'docs/TEAM-SYNC.md', // `lexicon org`, `lexicon remote` and `lexicon list --why` are documented as unbuilt
  'docs/COMMERCIAL.md', // the same unbuilt `lexicon remote`
  'docs/pricing-content.md', // pricing copy for that unbuilt feature
  'docs/MATCHING.md', // `lexicon file`, `lexicon store` are quoted dictated words, not invocations
  'docs/BENCHMARK.md', // same: quoted dictated words
  'docs/BENCHMARKS.md', // same
]);

/** Every root, docs/, bench/ and examples/ markdown or text file, plus the plugin and app docs, that documents shipped commands. */
export function scannedDocs(): string[] {
  const files = readdirSync(root)
    .filter((f) => f.endsWith('.md') || f.endsWith('.txt'))
    .concat(
      ['docs', 'bench', 'bench/audio', 'examples'].flatMap((dir) =>
        readdirSync(path.join(root, dir))
          .filter((f) => f.endsWith('.md') || f.endsWith('.txt'))
          .map((f) => `${dir}/${f}`),
      ),
    );
  // Shipped plugin text and app READMEs that also tell a reader to run `lexicon`.
  files.push(
    'commands/lexicon.md',
    'skills/lexicon/SKILL.md',
    'apps/macos/LexiconBar/MANUAL-FIX-EVERYWHERE.md',
    'apps/windows/README.md',
    'scripts/bench/README.md',
  );
  return files.filter((f) => !NOT_COMMAND_DOCS.has(f)).sort();
}

describe('README lexicon commands match the CLI', () => {
  const program = cliProgram();
  const invocations = readmeInvocations(readme);

  it('finds the README command examples, so the scan cannot pass on an empty list', () => {
    expect(invocations.length).toBeGreaterThanOrEqual(10);
  });

  it.each([...new Set(invocations)])('%s uses a registered command and known flags', (line) => {
    expect(commandProblem(program, line)).toBeNull();
  });

  it('fails on a README that names a command or flag that does not exist', () => {
    const fixture = [
      '```bash', 'lexicon nosuchthing', 'lexicon list --nosuchflag', 'lexicon list', '```', 'Run `lexicon fakecmd` now.',
    ].join('\n');
    const problems = readmeInvocations(fixture).map((line) => commandProblem(program, line));
    expect(problems.filter(Boolean)).toHaveLength(3);
    expect(problems[2]).toBeNull();
  });

  it('states the real command count and links the full reference that lists every command', () => {
    // Count what `lexicon --help` lists, as the README sentence and scripts/check-facts.mjs do:
    // hidden commands (the `install-claude` alias) and the implicit `help` are not counted.
    const listed = program.createHelp().visibleCommands(program).filter((cmd) => cmd.name() !== 'help');
    expect(listed.length).toBeGreaterThan(0);
    expect(readme).toContain(`A CLI with ${listed.length} commands`);
    expect(readme).toContain('(docs/CLI.md)');
    expect(readme).toContain('(docs/MCP.md)');
  });
});

describe('documented lexicon commands outside the README match the CLI', () => {
  const program = cliProgram();
  const files = scannedDocs();

  it('scans the command-bearing docs, so the check cannot pass on an empty list', () => {
    expect(files).toContain('docs/QUICKSTART.md');
    expect(files).toContain('docs/AGENTS.md');
    expect(files).toContain('docs/COPY-PASTE.md');
    expect(files).toContain('llms-full.txt');
    expect(files.length).toBeGreaterThan(30);
  });

  it.each(files)('%s', (file) => {
    const invocations = [...new Set(readmeInvocations(readFileSync(path.join(root, file), 'utf8')))];
    const problems = invocations.map((line) => commandProblem(program, line)).filter(Boolean);
    expect(problems).toEqual([]);
  });
});
