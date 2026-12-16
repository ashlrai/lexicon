/**
 * Generates docs/CLI.md from the real `--help` output of every `lexicon`
 * command, so the reference can never drift from the code.
 *
 *   npm run docs:cli
 *
 * Builds the commander program in-process from source (`src/cli/program.ts`),
 * so no build step and no per-command child spawns are needed. Commands are
 * discovered from the top-level help, which means new commands registered
 * anywhere (program.ts or a cmd-*.ts module) are picked up.
 */
import { CommanderError } from 'commander';
import type { Command } from 'commander';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IO } from '../src/cli/args.js';
import { buildProgram } from '../src/cli/program.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(REPO_ROOT, 'docs', 'CLI.md');

/** Fixed width so the output is identical on every terminal and in CI. */
const HELP_WIDTH = 80;

const sink: IO = { stdout: () => undefined, stderr: () => undefined };

function captureTree(command: Command, write: (chunk: string) => void): void {
  command.exitOverride();
  command.configureHelp({ helpWidth: HELP_WIDTH });
  command.configureOutput({ writeOut: write, writeErr: write });
  for (const sub of command.commands) captureTree(sub, write);
}

function help(args: readonly string[]): string {
  let stdout = '';
  const program = buildProgram(sink);
  // Mirror src/cli/run.ts so `doctor|status` matches the shipped CLI help.
  program.commands.find((command) => command.name() === 'doctor')?.alias('status');
  captureTree(program, (chunk) => { stdout += chunk; });
  try {
    program.parse(['node', 'lexicon', ...args, '--help']);
  } catch (err) {
    if (!(err instanceof CommanderError) || err.code !== 'commander.helpDisplayed') throw err;
  }
  return stdout.replace(/\r\n/g, '\n').trimEnd();
}

interface CommandEntry {
  /** Primary name, e.g. `remove` (aliases like `rm` are kept in `signature`). */
  name: string;
  /** The usage column from the top-level help, e.g. `remove|rm [options] <canonical>`. */
  signature: string;
  description: string;
}

/**
 * Parses commander's `Commands:` block. Each entry is
 * `  <signature padded>  <description>`; a continuation line is indented deeper.
 */
function parseCommands(topHelp: string): CommandEntry[] {
  const lines = topHelp.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === 'Commands:');
  if (start === -1) throw new Error('could not find the Commands: section in `lexicon --help`');
  const entries: CommandEntry[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue;
    const m = /^ {2}(\S[^\n]*?) {2,}(\S.*)$/.exec(line);
    if (!m) {
      // Continuation of the previous description.
      if (entries.length > 0 && /^\s{4,}/.test(line)) entries[entries.length - 1].description += ` ${line.trim()}`;
      continue;
    }
    const signature = m[1].trim();
    const name = signature.split(/[\s|]/)[0];
    if (name === 'help') continue;
    entries.push({ name, signature, description: m[2].trim() });
  }
  return entries;
}

function fence(text: string): string {
  return `\`\`\`text\n${text}\n\`\`\``;
}

function anchor(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

const examples: Record<string, string> = {
  'terms add': 'terms add Ashlr.AI --heard Ashler --dry-run --json',
  'pending list': 'pending list --json',
  'pending accept': 'pending accept --all --dry-run --json',
  'pending reject': 'pending reject --all --dry-run --json',
  'pack list': 'pack list --json',
  'pack add': 'pack add developer --dry-run --json',
  'pack remove': 'pack remove developer --dry-run --json',
  'pack show': 'pack show developer --json',
  'pack search': 'pack search cardiology --registry registry/index.example.yaml --json',
  'pack update': 'pack update --dry-run --json',
  'pack validate': 'pack validate registry/packs/cardiology.yaml --json',
};

function nestedRows(args: string[], output: string): string[] {
  if (!/^Commands:$/m.test(output)) return [];
  return parseCommands(output).flatMap((command) => {
    const child = [...args, command.name];
    const name = child.join(' ');
    const childHelp = help(child);
    const options = [...childHelp.matchAll(/^ {2}(-[^\n]*?) {2,}/gm)].map((m) => `\`${m[1]}\``).join(', ');
    const example = examples[name];
    if (!example) throw new Error(`add a copy-paste example for lexicon ${name}`);
    const cells = [`\`lexicon ${args.join(' ')} ${command.signature}\``, command.description, options, `\`lexicon ${example}\``];
    return [`| ${cells.map((cell) => cell.replaceAll('|', '\\|')).join(' | ')} |`, ...nestedRows(child, childHelp)];
  });
}

async function main(): Promise<void> {
  const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };
  const top = help([]);
  const commands = parseCommands(top);

  const out: string[] = [];
  out.push('# CLI reference');
  out.push('');
  out.push(
    'Every command and flag, for when you know what you want to do and need the exact spelling. ' +
      'If you are still deciding, [QUICKSTART.md](QUICKSTART.md) and the task pages in ' +
      '[the docs index](README.md) are better starting points.',
  );
  out.push('');
  out.push(
    `Generated from \`lexicon --help\` (v${pkg.version}) by \`npm run docs:cli\`. Do not edit by hand; ` +
      'change the command definitions in `src/cli/` and re-run the generator.',
  );
  out.push('');
  out.push('Global option: `--cwd <dir>` sets the directory used to find the project `.lexicon.yaml`.');
  out.push('', 'For agents, append `--json=v1` to any command for one `{ schemaVersion: 1, ok, data }` document. `data` contains the command result, including `error` and `nextStep` on a refusal. Existing `--json` payloads stay compatible. See [CLI-JSON.md](CLI-JSON.md).');
  out.push('');
  out.push('## Commands');
  out.push('');
  out.push('| Command | Does |');
  out.push('|---|---|');
  for (const c of commands) {
    out.push(`| [\`lexicon ${c.signature.replace(/\|/g, '\\|')}\`](#lexicon-${anchor(c.name)}) | ${c.description} |`);
  }
  out.push('');
  out.push('## `lexicon`');
  out.push('');
  out.push(fence(top));
  const nested: string[] = [];
  for (const c of commands) {
    out.push('');
    out.push(`## \`lexicon ${c.name}\``);
    out.push('');
    const output = help([c.name]);
    out.push(fence(output));
    nested.push(...nestedRows([c.name], output));
  }
  out.push('', '## Nested commands', '',
    'All options below come from each command\'s `--help`; use it for defaults and argument descriptions. Global `--cwd <dir>` also applies. Write examples preview with `--dry-run`. The registry and pack-file examples run from a source checkout.', '',
    '| Command | Does | Options | Example |', '|---|---|---|---|', ...nested);
  out.push('');
  // Points onward, never back at QUICKSTART.md, which is where most readers of
  // this page came from. No em-dashes: CONTRIBUTING.md bans them in docs, and
  // this file is a doc even though a script writes it.
  out.push('## See also');
  out.push('');
  out.push('- [MCP.md](MCP.md) has the same capabilities as tools your agent can call.');
  out.push('- [GROWING.md](GROWING.md) covers the commands that fill the lexicon for you.');
  out.push('- [LEXICON-FILE.md](LEXICON-FILE.md) is the file these commands read and write.');
  out.push('');
  out.push('Back to [the docs index](README.md).');
  out.push('');

  await fs.mkdir(path.dirname(OUT), { recursive: true });
  await fs.writeFile(OUT, out.join('\n'), 'utf8');
  console.log(`wrote ${path.relative(REPO_ROOT, OUT)} (${commands.length} commands)`);
}

await main();
