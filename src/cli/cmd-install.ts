/**
 * `lexicon install [client]`: print (or with --apply, write) the MCP client
 * configuration that points an agent at the lexicon stdio server.
 *
 * Every writer merges into the existing file, never clobbers unrelated keys,
 * and is idempotent: a second run with the same inputs reports "nothing
 * changed". JSON files are written with 2-space indentation; the Codex TOML
 * file is edited as text (one `[mcp_servers.lexicon]` block) so we do not
 * need a TOML library.
 *
 * `claude` delegates to runInstallClaude below (which also merges the
 * UserPromptSubmit and SessionStart hooks). `lexicon install claude` is the
 * documented spelling; `lexicon install-claude` is a hidden alias kept for
 * back-compat and forwards here (see index.ts).
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../util/atomic.js';
import { errorCode, errorMessage } from '../util/errors.js';
import { readFileIfPresent } from '../util/fs.js';
import { readJsonFile, writeJsonFile } from '../util/json.js';
import { isRecord } from '../util/record.js';
import { homeDir, xdgConfigHome } from '../util/xdg.js';
import { posixShellWord, powerShellWord } from '../core/index.js';
import { CliRefusal, bold, debugStack, dim, errorNextStep, green, indent, jsonError, line, red, resolveCwd, safe, safeLines, safeMessage, safePath, shownCommand, yellow } from './io.js';
import type { CommonOptions, IO } from './io.js';
import {
  HOOK_EVENTS,
  claudeConfigDir,
  commandFailure,
  defaultExec,
  findInstalledLexiconPlugin,
  hookConfigFor,
  hookTimeoutFor,
  isInstalledLexiconServer,
  launchCommandLine,
  launchFor,
  mergeHookIntoSettings,
  parseClaudeMcpGet,
  claudeRegistrationFile,
  claudeUserConfigPath,
  readClaudeRegistrationAt,
  resolveIntegrationPaths,
} from './claude-settings.js';
import type { ClaudeMcpRegistration, ClaudeRegistrationFiles } from './claude-settings.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export { INSTALL_CLIENTS, type InstallClient } from './client-names.js';
import { INSTALL_CLIENTS, suggestClient, type InstallClient } from './client-names.js';
import { plain } from '../util/text.js';
import { printJson } from './args.js';

export interface InstallOptions extends CommonOptions {
  /** Write the change instead of printing it. */
  apply?: boolean;
  /** `user` (default) or `project`. For non-Claude clients `project` equals --project. */
  scope?: string;
  /** Write the project-level config (./.cursor/mcp.json etc.) instead of the user-level one. */
  project?: boolean;
  /** Override the home directory (test hook). */
  home?: string;
  /**
   * Print one JSON document instead of the text: `{ ok: true, client, scope,
   * applied, written, output }` (`written` the files `--apply` touched, `output`
   * the text the command would have printed) or `{ ok: false, error, nextStep }`.
   */
  json?: boolean;
}

export interface InstallDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Directory containing the built CLI (dist/cli). Default: the package root's dist/cli. */
  cliDir?: string;
  /**
   * Runs `claude mcp add` for the `claude` client; must throw on failure.
   * Default `defaultExec`. Forwarded to `runInstallClaude` so a test can
   * describe what the claude CLI did without one being on the machine.
   */
  exec?: (file: string, args: readonly string[]) => string;
  /** Called once per config file touched under `--apply` (setup uses it for its summary). */
  onWritten?: (file: string, outcome: InstallOutcome) => void;
}

/** A stdio MCP server entry in the shape every client except VS Code uses. */
export interface StdioServerEntry {
  command: string;
  args: string[];
  /** Variables the server needs to find the same lexicon as this shell (see lexiconServerEnv). */
  env?: Record<string, string>;
}

/** Variables `lexicon install` carries into a client's MCP entry when they are set. */
export const PASSTHROUGH_ENV = ['LEXICON_PATH', 'LEXICON_CWD'] as const;

/**
 * The lexicon variables set in `env`, as absolute paths (resolved against
 * `cwd`), or undefined when none is set. `names` defaults to PASSTHROUGH_ENV;
 * `lexicon serve --install` passes its own list (SERVE_PASSTHROUGH_ENV).
 *
 * A GUI client (Claude Desktop, Cursor, VS Code) does not start from the
 * user's shell, so a server it launches never sees an exported LEXICON_PATH:
 * it silently reads ~/.config/lexicon/lexicon.yaml instead of the file the
 * user installed from. Writing them into the entry makes the installed server
 * read the same lexicon `lexicon install` was run against. Relative values
 * are resolved here because the client's working directory is not ours.
 */
export function lexiconServerEnv(
  env: NodeJS.ProcessEnv,
  cwd: string,
  names: readonly string[] = PASSTHROUGH_ENV,
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) out[name] = path.resolve(cwd, value);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** VS Code's `servers` map requires an explicit transport type. */
export interface VsCodeServerEntry extends StdioServerEntry {
  type: 'stdio';
}

/** Where a client keeps its config and what the lexicon entry looks like inside it. */
export interface InstallTarget {
  client: InstallClient;
  /** Human name used in headings. */
  label: string;
  /** Absolute path of the file to merge into. */
  file: string;
  /** JSON top-level key holding the server map, or `toml` for Codex. */
  format: 'json' | 'toml';
  /** For JSON targets: the top-level key (`mcpServers` or `servers`). */
  key: 'mcpServers' | 'servers';
  /** The `lexicon` entry to merge under `key`. */
  entry: StdioServerEntry | VsCodeServerEntry;
}

/** Result of one merge, used by both the JSON and TOML writers. */
export interface MergeResult<T> {
  next: T;
  changed: boolean;
}

function isInstallClient(value: string): value is InstallClient {
  return (INSTALL_CLIENTS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Absolute path to the MCP server entry, resolved from the built CLI's
 * directory: the self-contained plugin/mcp-server.mjs when present, else
 * dist/mcp/server.js (see resolveIntegrationPaths).
 */
export function resolveServerPath(cliDir?: string): string {
  return resolveIntegrationPaths(cliDir).server;
}

interface PathContext {
  home: string;
  cwd: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  project: boolean;
}

/**
 * %APPDATA% on Windows, with a sane fallback when the variable is unset or
 * blank. A blank one (`set APPDATA=`) passed `??`, so the config path came
 * out relative (`Claude\claude_desktop_config.json`) and was written under
 * the current directory, where Claude Desktop never looks.
 */
function pathFor(platform: NodeJS.Platform): typeof path.win32 {
  return platform === 'win32' ? path.win32 : path;
}

function appData(ctx: PathContext): string {
  const value = ctx.env.APPDATA?.trim();
  return value ? value : pathFor(ctx.platform).join(ctx.home, 'AppData', 'Roaming');
}

/** `$CODEX_HOME` when set, else `~/.codex`. */
function codexHome(ctx: PathContext): string {
  const override = ctx.env.CODEX_HOME?.trim();
  return override ? override : path.join(ctx.home, '.codex');
}

/** `$GEMINI_CLI_HOME/.gemini` when set, else `~/.gemini`. */
function geminiHome(ctx: PathContext): string {
  const override = ctx.env.GEMINI_CLI_HOME?.trim();
  return path.join(override ? override : ctx.home, '.gemini');
}

/** The config file each client reads. Throws when the client has no project-level file. */
export function configPathFor(client: Exclude<InstallClient, 'claude' | 'generic'>, ctx: PathContext): string {
  const { home, cwd, platform, project } = ctx;
  switch (client) {
    case 'codex':
      // `CODEX_HOME` relocates the whole ~/.codex directory (documented, and
      // Codex errors out when it points somewhere that does not exist).
      return project ? path.join(cwd, '.codex', 'config.toml') : path.join(codexHome(ctx), 'config.toml');
    case 'cursor':
      // Cursor documents only the `~/.cursor/mcp.json` form and honours no
      // env override; `~` is %USERPROFILE% on Windows, which os.homedir() gives.
      return project ? path.join(cwd, '.cursor', 'mcp.json') : path.join(home, '.cursor', 'mcp.json');
    case 'windsurf':
      if (project) throw noProjectConfig('windsurf');
      return path.join(home, '.codeium', 'windsurf', 'mcp_config.json');
    case 'gemini':
      // `GEMINI_CLI_HOME` moves the directory that holds `.gemini`, not the
      // `.gemini` directory itself.
      return project ? path.join(cwd, '.gemini', 'settings.json') : path.join(geminiHome(ctx), 'settings.json');
    case 'claude-desktop': {
      if (project) throw noProjectConfig('claude-desktop');
      if (platform === 'darwin') {
        return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
      }
      if (platform === 'win32') return path.win32.join(appData(ctx), 'Claude', 'claude_desktop_config.json');
      // Linux is best effort: Anthropic documents only the macOS and Windows
      // paths, so follow the XDG variable when it is set rather than assuming
      // ~/.config.
      return path.join(xdgConfigHome(ctx.env, home), 'Claude', 'claude_desktop_config.json');
    }
    case 'vscode': {
      if (project) return path.join(cwd, '.vscode', 'mcp.json');
      if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
      if (platform === 'win32') return path.win32.join(appData(ctx), 'Code', 'User', 'mcp.json');
      // Not XDG: VS Code hardcodes $HOME/.config/Code on Linux and ignores
      // XDG_CONFIG_HOME (userDataProfile.ts). Honouring the variable here
      // would write a file VS Code never reads.
      return path.join(home, '.config', 'Code', 'User', 'mcp.json');
    }
  }
}

/** Name of the rules/memory file the export hint should point at. */
function rulesFileFor(client: InstallClient): string {
  switch (client) {
    case 'claude':
      return 'CLAUDE.md';
    case 'codex':
      return 'AGENTS.md';
    case 'cursor':
      return '.cursor/rules/lexicon.mdc';
    case 'windsurf':
      return '.windsurfrules';
    case 'gemini':
      return 'GEMINI.md';
    case 'claude-desktop':
      return 'the project instructions (or Settings > Profile > preferences)';
    case 'vscode':
      return '.github/copilot-instructions.md';
    default:
      return 'the agent’s rules or memory file';
  }
}

/**
 * What writing the file does not guarantee, per client, when the vendor's own
 * discovery rules have a condition we cannot check from here. Printed after
 * the write so the user is not left wondering why a correct config is being
 * ignored. Empty for the clients whose discovery is unconditional.
 */
function clientCaveat(client: InstallClient, project: boolean): string | undefined {
  if (client === 'codex' && project) {
    return 'Codex only reads a repo-local .codex/config.toml once you have marked this project as trusted; until then the file is loaded but disabled.';
  }
  if (client === 'vscode' && !project) {
    return 'VS Code keeps this file per profile. The path above is the default profile of VS Code stable; if you use a custom profile or Insiders, run "MCP: Open User Configuration" in VS Code and paste the entry there instead.';
  }
  if (client === 'gemini') {
    return 'If your settings.json sets mcp.allowed, add "lexicon" to that list or Gemini CLI will skip this server.';
  }
  return undefined;
}

/**
 * What the user does after the write so the client loads the new server. No
 * client here starts a server it was not running when its config changed on
 * disk: the CLIs (Claude Code, Codex, Gemini CLI) read their config when a
 * session starts, Claude Desktop only at launch, Cursor and VS Code on a
 * window reload, and Windsurf when its MCP panel is refreshed. Undefined for
 * `generic`, whose client is unknown.
 */
export function reloadStepFor(client: InstallClient): string | undefined {
  switch (client) {
    case 'claude':
      return 'restart Claude Code: a running session keeps the MCP servers and hooks it started with, so exit it and start a new one (/mcp then lists lexicon).';
    case 'codex':
      return 'restart Codex: it reads config.toml when a session starts, so exit any running codex session and start a new one (/mcp then lists lexicon).';
    case 'cursor':
      return 'reload the Cursor window (Command Palette: Developer: Reload Window) or restart Cursor, then check that lexicon is enabled in Cursor Settings > MCP.';
    case 'windsurf':
      return 'refresh the MCP servers in Windsurf (the refresh button in the Cascade MCP panel) or restart Windsurf.';
    case 'gemini':
      return 'restart Gemini CLI: it reads settings.json when it starts, so exit any running gemini session and start a new one (/mcp then lists lexicon).';
    case 'claude-desktop':
      return 'restart Claude Desktop: it reads this only at launch, so quit it completely (not just the window) and reopen it.';
    case 'vscode':
      return 'reload the VS Code window (Command Palette: Developer: Reload Window), or start lexicon from MCP: List Servers.';
    default:
      return undefined;
  }
}

function labelFor(client: InstallClient): string {
  switch (client) {
    case 'codex':
      return 'OpenAI Codex CLI';
    case 'cursor':
      return 'Cursor';
    case 'windsurf':
      return 'Windsurf';
    case 'gemini':
      return 'Gemini CLI';
    case 'claude-desktop':
      return 'Claude Desktop';
    case 'vscode':
      return 'VS Code';
    case 'claude':
      return 'Claude Code';
    default:
      return 'any MCP client';
  }
}

export function targetFor(
  client: Exclude<InstallClient, 'claude' | 'generic'>,
  serverPath: string,
  ctx: PathContext,
): InstallTarget {
  // `node <abs path>` normally; `npx -y @ashlr/lexicon@<v> mcp` when this copy
  // is running out of an npx or plugin cache, which may be deleted (see launchFor).
  const launch = launchFor(serverPath, 'mcp');
  const env = lexiconServerEnv(ctx.env, ctx.cwd);
  const base: StdioServerEntry = { command: launch.command, args: launch.args, ...(env ? { env } : {}) };
  const file = configPathFor(client, ctx);
  const common = { client, label: labelFor(client), file };
  switch (client) {
    case 'codex':
      return { ...common, format: 'toml', key: 'mcpServers', entry: base };
    case 'vscode':
      return { ...common, format: 'json', key: 'servers', entry: { type: 'stdio', ...base } };
    default:
      return { ...common, format: 'json', key: 'mcpServers', entry: base };
  }
}

// ---------------------------------------------------------------------------
// Pure merge helpers
// ---------------------------------------------------------------------------

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Merge `entry` as `<key>.lexicon` into a parsed JSON config. Never mutates the
 * input; every other key (and every other server) is preserved. `changed` is
 * false when the managed launch fields already match. Client-owned options
 * such as env, disabled, timeouts and allowlists survive a reinstall.
 */
export function mergeServerIntoJson(
  current: unknown,
  key: 'mcpServers' | 'servers',
  entry: StdioServerEntry | VsCodeServerEntry,
): MergeResult<Record<string, unknown>> {
  if (!isRecord(current)) {
    throw new Error('client config is not an object; refusing to overwrite it');
  }
  const base: Record<string, unknown> = structuredClone(current);
  const existingMap = base[key];
  if (existingMap !== undefined && !isRecord(existingMap)) {
    throw new Error(`"${key}" is not an object; refusing to overwrite it`);
  }
  const servers: Record<string, unknown> = isRecord(existingMap) ? existingMap : {};
  const existingEntry = servers.lexicon;
  if (existingEntry !== undefined && !isRecord(existingEntry)) {
    throw new Error('"lexicon" is not an object; refusing to overwrite it');
  }
  // A remote entry cannot safely become stdio by retaining its URL or
  // transport discriminator. Leave it intact for an explicit manual choice.
  if (isRecord(existingEntry) && (
    ['url', 'httpUrl', 'serverUrl', 'sseUrl'].some(key => key in existingEntry)
    || (existingEntry.type !== undefined && existingEntry.type !== 'stdio')
  )) {
    throw new Error('"lexicon" uses a different transport; resolve its remote fields before installing stdio');
  }
  const mergedEntry: Record<string, unknown> = { ...(isRecord(existingEntry) ? existingEntry : {}), ...structuredClone(entry) };
  // Ours fill in what the entry lacks; a variable the user already set there
  // (their own LEXICON_PATH included) is theirs and is kept.
  if (entry.env && isRecord(existingEntry) && isRecord(existingEntry.env)) {
    mergedEntry.env = { ...entry.env, ...existingEntry.env };
  }
  if (deepEqual(existingEntry, mergedEntry)) {
    return { next: base, changed: false };
  }
  servers.lexicon = mergedEntry;
  base[key] = servers;
  return { next: base, changed: true };
}

/** TOML basic-string literal. JSON's escaping rules are a subset of TOML's. */
function tomlString(s: string): string {
  return JSON.stringify(s);
}

export const CODEX_TABLE = 'mcp_servers.lexicon';

/** The `[mcp_servers.lexicon]` block for Codex's config.toml (no trailing newline). */
export function codexBlock(entry: StdioServerEntry): string {
  const lines = [
    `[${CODEX_TABLE}]`,
    `command = ${tomlString(entry.command)}`,
    `args = [${entry.args.map(tomlString).join(', ')}]`,
  ];
  if (entry.env) {
    const pairs = Object.entries(entry.env).map(([k, v]) => `${k} = ${tomlString(v)}`);
    lines.push(`env = { ${pairs.join(', ')} }`);
  }
  return lines.join('\n');
}

/**
 * Add `values` to an existing `[header]` table, after its last key line. A key
 * the table already sets is left as the user wrote it, like every other key,
 * comment and table. `text` must contain the header.
 */
export function upsertTomlKeys(text: string, header: string, values: Record<string, string>): MergeResult<string> {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => tomlHeaderRe(header).test(l));
  if (start === -1) throw new Error(`[${header}] not found`);
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end] ?? '')) end += 1;
  while (end > start + 1 && isBlankOrComment(lines[end - 1] ?? '')) end -= 1;
  const append: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    const keyRe = new RegExp(`^\\s*"?${key}"?\\s*=`);
    if (!lines.some((l, i) => i > start && i < end && keyRe.test(l))) append.push(`${key} = ${tomlString(value)}`);
  }
  lines.splice(end, 0, ...append);
  const next = lines.join('\n');
  return { next, changed: next !== text };
}

/**
 * Read a TOML dotted key (`a.b`, `a."b"`, `'a' . b`) from `text` at `from`,
 * up to the first character after it that is not whitespace. Undefined when
 * there is no key there.
 */
function readTomlKey(text: string, from: number): { parts: string[]; end: number } | undefined {
  const parts: string[] = [];
  let i = from;
  for (;;) {
    while (text[i] === ' ' || text[i] === '\t') i += 1;
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      if (j >= text.length) return undefined;
      try {
        parts.push(JSON.parse(text.slice(i, j + 1)) as string);
      } catch {
        return undefined;
      }
      i = j + 1;
    } else if (c === "'") {
      const j = text.indexOf("'", i + 1);
      if (j < 0) return undefined;
      parts.push(text.slice(i + 1, j));
      i = j + 1;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(text.slice(i));
      if (!m) return undefined;
      parts.push(m[0]);
      i += m[0].length;
    }
    while (text[i] === ' ' || text[i] === '\t') i += 1;
    if (text[i] !== '.') return { parts, end: i };
    i += 1;
  }
}

/** The key of a `[table]` (or, with `array`, `[[table]]`) header line; undefined for any other line. */
function tomlHeaderKey(line: string): { parts: string[]; array: boolean } | undefined {
  const m = /^\s*(\[\[?)/.exec(line);
  if (!m) return undefined;
  const array = m[1] === '[[';
  const key = readTomlKey(line, (m[0] ?? '').length);
  if (!key) return undefined;
  const close = array ? ']]' : ']';
  if (!line.startsWith(close, key.end)) return undefined;
  return /^\s*(#.*)?$/.test(line.slice(key.end + close.length)) ? { parts: key.parts, array } : undefined;
}

function sameKey(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((p, i) => p === b[i]);
}

/**
 * Matches the `[header]` line of the table `header` (a dotted key of bare
 * parts) however its key is spelled: `[mcp_servers."lexicon"]`,
 * `[ mcp_servers . 'lexicon' ]`. Only `[mcp_servers.lexicon]` matched, so a
 * quoted spelling of the same table got a second one appended, and Codex
 * refuses a file that defines a table twice.
 */
function tomlHeaderRe(header: string): { test(line: string): boolean } {
  return { test: (line: string): boolean => isTomlTableHeader(line, header) };
}

/**
 * True when `line` is the `[header]` line of the table `header` (a dotted key
 * of bare parts) however its key is spelled, or with `orSubTable` the header
 * of one of its sub-tables (`[header.env]`). Never an array-of-tables header.
 * Shared by install and uninstall so both see the same table.
 */
export function isTomlTableHeader(line: string, header: string, opts: { orSubTable?: boolean } = {}): boolean {
  const want = header.split('.');
  const key = tomlHeaderKey(line);
  if (key === undefined || key.array) return false;
  return opts.orSubTable ? sameKey(key.parts.slice(0, want.length), want) : sameKey(key.parts, want);
}

/**
 * Where `text` defines the lexicon server other than through its own
 * `[mcp_servers.lexicon]` table and sub-tables: an inline table or dotted
 * keys under `[mcp_servers]` (`lexicon = { ... }`, `lexicon.command = ...`),
 * dotted keys in the root table (`mcp_servers.lexicon.command = ...`) or an
 * array of tables. A table appended beside any of these defines the server
 * twice. Lines inside multi-line strings are not told apart, so one that
 * looks like such a key there is reported too (a refusal, never a write).
 */
export function codexServerElsewhere(text: string): string | undefined {
  const own = CODEX_TABLE.split('.');
  const lines = text.split('\n');
  let table: string[] = [];
  for (const [n, l] of lines.entries()) {
    const header = tomlHeaderKey(l);
    if (header) {
      table = header.parts;
      if (header.array && sameKey(header.parts.slice(0, 2), own)) {
        return `defines the lexicon server as an array of tables ([[${header.parts.join('.')}]]) on line ${n + 1}`;
      }
      continue;
    }
    if (isBlankOrComment(l)) continue;
    const key = readTomlKey(l, 0);
    if (!key || l[key.end] !== '=') continue;
    if (sameKey(table.slice(0, 2), own)) continue;
    const full = [...table, ...key.parts];
    if (sameKey(full, own.slice(0, 1))) {
      // `mcp_servers = { ... }`: an inline table cannot be extended by a table header.
      return `defines [${own[0]}] as an inline table on line ${n + 1}, and a [${CODEX_TABLE}] table cannot be added to one`;
    }
    if (!sameKey(full.slice(0, 2), own)) continue;
    const where = table.length === 0 ? 'in the root table' : `under [${table.join('.')}]`;
    const inline = full.length === 2 && /^\s*\{/.test(l.slice(key.end + 1));
    return `defines the lexicon server as ${inline ? 'an inline table' : 'dotted keys'} ${where} on line ${n + 1}`;
  }
  return undefined;
}

/** An empty line or a `#` comment, as TOML tables end on either. */
export function isBlankOrComment(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === '' || trimmed.startsWith('#');
}

/**
 * Insert or replace one top-level TOML table in `text`. The table spans from
 * its `[header]` line to (not including) the next line that starts with `[`,
 * so sub-tables such as `[mcp_servers.lexicon.env]` and every other table are
 * left alone. `block` must start with the `[header]` line.
 */
export function upsertTomlTable(text: string, header: string, block: string): MergeResult<string> {
  const lines = text.split('\n');
  const headerRe = tomlHeaderRe(header);
  const start = lines.findIndex((l) => headerRe.test(l));
  const blockLines = block.split('\n');

  if (start === -1) {
    const trimmed = text.replace(/\s+$/, '');
    const next = trimmed === '' ? `${block}\n` : `${trimmed}\n\n${block}\n`;
    return { next, changed: true };
  }

  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end] ?? '')) end += 1;
  // Keep the old block's tail of blank and comment-only lines outside the
  // replacement: a user's `# keep me` sitting between our block and the next
  // table (or the end of the file) is theirs, not ours to rewrite.
  let bodyEnd = end;
  while (bodyEnd > start + 1 && isBlankOrComment(lines[bodyEnd - 1] ?? '')) bodyEnd -= 1;
  const oldBlock = lines.slice(start, bodyEnd).join('\n');
  if (oldBlock === block) return { next: text, changed: false };

  const nextLines = [...lines.slice(0, start), ...blockLines, ...lines.slice(bodyEnd)];
  let next = nextLines.join('\n');
  if (!next.endsWith('\n')) next += '\n';
  return { next, changed: true };
}

// ---------------------------------------------------------------------------
// File IO
// ---------------------------------------------------------------------------

export async function readText(file: string): Promise<{ text: string; existed: boolean }> {
  try {
    const text = await readFileIfPresent(file, 'utf8');
    return text === undefined ? { text: '', existed: false } : { text, existed: true };
  } catch (err) {
    throw Object.assign(new Error(`could not read ${file}: ${errorMessage(err)}`, { cause: err }), { code: errorCode(err), path: file });
  }
}

async function writeText(file: string, text: string): Promise<void> {
  // Through a temp file and a rename, as writeJsonFile does: an in-place
  // write that failed partway left config.toml cut short.
  await explainWrite(file, () => writeFileAtomic(file, text));
}

/**
 * Run `write` for `file`; a permission refusal (a read-only file or
 * directory, one owned by another user, a read-only volume) becomes a
 * refusal that says nothing was changed and how to go on. It surfaced as
 * Node's bare `EACCES: permission denied, open '<file>'`.
 */
export async function explainWrite(file: string, write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (err) {
    const code = errorCode(err);
    if (code !== 'EACCES' && code !== 'EPERM' && code !== 'EROFS') throw err;
    throw new CliRefusal(
      `could not write ${file} (${code}): it is read-only or not yours; nothing was changed`,
      `make it writable (ls -l ${posixShellWord(file)} shows who owns it; chmod u+w ${posixShellWord(file)}) and run this again, or add the entry shown above to it by hand`,
    );
  }
}

/**
 * What an apply did, for the report line, and what its undo has to name: a
 * server map (`mcpServers`, `servers`) the file did not have before, or a
 * `[mcp_servers.lexicon.env]` sub-table the env keys went into.
 */
interface Applied {
  outcome: InstallOutcome;
  addedKey?: boolean;
  envTable?: boolean;
}

/** Apply a JSON target. */
async function applyJson(target: InstallTarget, rerun: string): Promise<Applied> {
  const read = await readJsonFile(target.file);
  if (read.error !== undefined && read.unreadable) {
    const file = posixShellWord(target.file);
    throw new CliRefusal(
      `could not read ${target.file} (${read.error}); it was left as it is`,
      `make it readable and writable by you (ls -l ${file} shows who owns it; chmod u+rw ${file}), then run again: ${rerun}`,
    );
  }
  if (read.error !== undefined) {
    throw new CliRefusal(
      `${target.file} is not valid JSON (${read.error}); it was left as it is`,
      `fix the syntax at that line in an editor (or move the file aside if you do not need it), then run again: ${rerun}`,
    );
  }
  const current = read.exists ? read.value : {};
  const addedKey = !(isRecord(current) && target.key in current);
  let merged: MergeResult<Record<string, unknown>>;
  try {
    merged = mergeServerIntoJson(current, target.key, target.entry);
  } catch (err) {
    throw mergeRefusal(target, err, rerun);
  }
  const { next, changed } = merged;
  if (!changed) return { outcome: 'unchanged' };
  await explainWrite(target.file, () => writeJsonFile(target.file, next, read.text));
  return { outcome: read.exists ? 'updated' : 'created', addedKey };
}

/**
 * mergeServerIntoJson's refusal, naming the file it refused and what to edit
 * in it. On its own it said `"mcpServers" is not an object; refusing to
 * overwrite it` without saying which client config held it.
 */
function mergeRefusal(target: InstallTarget, err: unknown, rerun: string): CliRefusal {
  const message = errorMessage(err);
  const fix = message.includes('different transport')
    ? `the "lexicon" entry under "${target.key}" points at a remote server; remove that entry (or rename it if you still use it)`
    : `make the file a JSON object whose "${target.key}" is an object of servers, each server an object (or move the file aside if you do not need it)`;
  return new CliRefusal(`${target.file}: ${message}; nothing was changed`, `${fix}, then run again: ${rerun}`);
}

function mergeChanged(first: MergeResult<string>, second: MergeResult<string>): MergeResult<string> {
  return { next: second.next, changed: first.changed || second.changed };
}

/** Codex's config.toml `text` with the lexicon table merged in, and whether the env keys went into a sub-table. */
function planToml(text: string, target: InstallTarget): MergeResult<string> & { subTable: boolean } {
  const elsewhere = codexServerElsewhere(text);
  if (elsewhere) {
    throw new CliRefusal(
      `${target.file} already ${elsewhere}; nothing was changed`,
      `replace that definition with the [${CODEX_TABLE}] table shown above (or remove it), then run this again`,
    );
  }
  const { env, ...launch } = target.entry;
  const envTable = `${CODEX_TABLE}.env`;
  // A user who keeps the server's variables in a `[mcp_servers.lexicon.env]`
  // sub-table gets ours added there: an inline `env = {...}` beside it would
  // define the key twice, which TOML rejects.
  const subTable = env !== undefined && text.split('\n').some((l) => tomlHeaderRe(envTable).test(l));
  const table = upsertTomlTable(text, CODEX_TABLE, codexBlock(subTable ? launch : target.entry));
  return { ...(subTable && env ? mergeChanged(table, upsertTomlKeys(table.next, envTable, env)) : table), subTable };
}

async function applyToml(target: InstallTarget): Promise<Applied> {
  const { text, existed } = await readText(target.file);
  const { next, changed, subTable } = planToml(text, target);
  if (!changed) return { outcome: 'unchanged', envTable: subTable };
  await writeText(target.file, next);
  return { outcome: existed ? 'updated' : 'created', envTable: subTable };
}

/**
 * True when `--apply` would leave `target.file` as it is: the lexicon entry
 * there already matches. False when it would write, or when the file cannot
 * be read or merged (the apply reports why).
 */
async function alreadyInstalled(target: InstallTarget): Promise<boolean> {
  try {
    if (target.format === 'toml') {
      const { text, existed } = await readText(target.file);
      return existed && !planToml(text, target).changed;
    }
    const read = await readJsonFile(target.file);
    if (!read.exists || read.error !== undefined) return false;
    return !mergeServerIntoJson(read.value, target.key, target.entry).changed;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

function jsonSnippet(key: 'mcpServers' | 'servers', entry: StdioServerEntry | VsCodeServerEntry): string {
  return JSON.stringify({ [key]: { lexicon: entry } }, null, 2);
}

/**
 * The command a preview names to write what it showed: `lexicon install
 * <client>` with the flags this run was given (`--cwd`, `--scope` or
 * `--project`, `--home`) and `--apply`, so the line can be copied as it is.
 * `--cwd` is named only when it is not the current directory.
 */
export function installApplyCommand(client: InstallClient, opts: InstallOptions): string {
  const words = ['lexicon'];
  if (opts.cwd !== undefined && path.resolve(opts.cwd) !== process.cwd()) words.push('--cwd', opts.cwd);
  words.push('install', client);
  if (opts.scope !== undefined) words.push('--scope', opts.scope);
  else if (opts.project) words.push('--project');
  if (opts.home) words.push('--home', opts.home);
  words.push('--apply');
  return shownCommand(words);
}

/** How to take the lexicon entry back out of a client's config file by hand. */
/**
 * How to take the entry back out, leaving nothing behind: the table or entry,
 * plus the `[mcp_servers.lexicon.env]` sub-table the env keys went into (left
 * alone, Codex reads it as a server with no command), the server map this
 * run added, or the whole file when this run created it.
 */
function undoEntry(target: InstallTarget, applied: Applied): string {
  const file = safePath(target.file);
  const what =
    target.format === 'toml'
      ? `delete the [${CODEX_TABLE}] table${applied.envTable ? ` and its [${CODEX_TABLE}.env] table` : ''} from ${file}`
      : `delete the "lexicon" entry under "${target.key}" in ${file}${applied.addedKey && applied.outcome === 'updated' ? `, and "${target.key}" itself, which this run added` : ''}`;
  return applied.outcome === 'created' ? `${what} (this run created the file, so deleting it undoes this)` : what;
}

function printExportHint(io: IO, step: number, client: InstallClient): void {
  line(io, bold(`${step}. Give ${labelFor(client)} the vocabulary`));
  line(io, `   lexicon export claude-md >> ${rulesFileFor(client)}`);
  line(io, dim('   (paste the markdown into that file so the model prefers the canonical spellings even without the MCP tool)'));
}

function printGeneric(io: IO, serverPath: string, env: Record<string, string> | undefined): void {
  const launch = launchFor(serverPath, 'mcp');
  line(io, bold('Generic MCP client configuration'));
  line(io, indent(jsonSnippet('mcpServers', { command: launch.command, args: launch.args, ...(env ? { env } : {}) }), '   '));
  line(io);
  line(io, bold('Supported clients'));
  for (const c of INSTALL_CLIENTS) {
    if (c === 'generic') continue;
    line(io, `   lexicon install ${c}`);
  }
  line(io);
  line(io, dim('name a client and add --apply to write its config, --project for the repo-level file where the client supports one'));
  line(io);
  printExportHint(io, 1, 'generic');
}

/**
 * Handler for `lexicon install [client]`. Returns an exit code.
 * Unknown clients and bad flag combinations throw (index.ts prints the message).
 */
export async function runInstall(
  client: string | undefined,
  opts: InstallOptions,
  io: IO,
  deps: InstallDeps = {},
): Promise<number> {
  if (opts.json) return runInstallJson(client, opts, io, deps);
  return installText(client, opts, io, deps);
}

/** What `lexicon install --json` prints when it succeeds. */
export interface InstallJsonResult {
  ok: true;
  /** The client as resolved (`generic` when none was named). */
  client: string;
  scope: 'user' | 'project';
  applied: boolean;
  /** Each config file `--apply` touched and what happened to it; empty for a preview. */
  written: { file: string; outcome: InstallOutcome }[];
  /** The text `lexicon install` prints without --json, uncoloured. */
  output: string;
}

/**
 * `lexicon install --json`: the text run into a buffer, wrapped in one
 * document. An unknown client or scope (and any other refusal) is
 * `{ ok: false, error, nextStep }`, so a script never parses prose.
 */
async function runInstallJson(client: string | undefined, opts: InstallOptions, io: IO, deps: InstallDeps): Promise<number> {
  let out = '';
  let err = '';
  const buffer: IO = {
    stdout: (s) => {
      out += s;
    },
    stderr: (s) => {
      err += s;
    },
  };
  const written: { file: string; outcome: InstallOutcome }[] = [];
  const onWritten = (file: string, outcome: InstallOutcome): void => {
    written.push({ file, outcome });
    deps.onWritten?.(file, outcome);
  };

  const name = (client ?? 'generic').toLowerCase();
  let code: number;
  try {
    code = await installText(client, { ...opts, json: false }, buffer, { ...deps, onWritten });
  } catch (e) {
    const message = errorMessage(e);
    const nextStep =
      errorNextStep(e) ?? `fix the problem in error, then run lexicon install ${name}${opts.apply ? ' --apply' : ''} --json again`;
    printJson(io, jsonError(message, nextStep));
    // On stderr too, as every other --json refusal (`fail`, `refuse`) is.
    io.stderr(`lexicon: ${safeMessage(message)}\nlexicon: ${safeMessage(nextStep)}\n`);
    debugStack(io, e);
    return 1;
  }
  if (err) io.stderr(err);
  if (code !== 0) {
    printJson(io, {
      ...jsonError(`lexicon install ${name} did not complete; output says which step failed`, `fix that step, then run lexicon install ${name}${opts.apply ? ' --apply' : ''} --json again`),
      output: plain(out),
    });
    return code;
  }
  const scope = (opts.scope ?? (opts.project ? 'project' : 'user')) as 'user' | 'project';
  const result: InstallJsonResult = { ok: true, client: name, scope, applied: opts.apply === true, written, output: plain(out) };
  printJson(io, result);
  return 0;
}

async function installText(
  client: string | undefined,
  opts: InstallOptions,
  io: IO,
  deps: InstallDeps,
): Promise<number> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const home = opts.home ? path.resolve(opts.home) : homeDir();
  const cwd = resolveCwd(opts);
  const serverPath = resolveServerPath(deps.cliDir);

  const scope = opts.scope ?? (opts.project ? 'project' : 'user');
  if (scope !== 'user' && scope !== 'project') {
    throw badScope(scope);
  }
  // Taken as project, the preview showed the repo file while the --apply line
  // it printed (--scope user) wrote the user one, and --json said "user".
  if (scope === 'user' && opts.project === true) {
    throw new CliRefusal('--scope user and --project contradict each other; nothing was changed', 'pass one of them: --scope user for your own config, or --project (--scope project) for the repo-level file');
  }
  const project = scope === 'project';

  const name = (client ?? 'generic').toLowerCase();
  if (!isInstallClient(name)) {
    const meant = suggestClient(name, INSTALL_CLIENTS);
    throw new CliRefusal(
      `unknown client "${client}" (expected one of: ${INSTALL_CLIENTS.join(', ')})`,
      meant
        ? `did you mean ${meant}? run: lexicon install ${meant}${opts.apply ? ' --apply' : ''}`
        : 'name one of them, e.g. lexicon install cursor; lexicon install with no client prints a config block to paste into any other MCP client',
    );
  }

  if (name === 'generic') {
    // There is no generic config file, so --apply or --project with no client
    // would print the snippet and write nothing, exit 0, though the printout
    // said "add --apply to write the config".
    if (opts.apply || project) {
      // Name the flag as typed: `--scope project` was reported as `--project`.
      const scopeFlag = opts.project === true ? '--project' : '--scope project';
      const flags = [opts.apply ? '--apply' : '', project ? scopeFlag : ''].filter(Boolean).join(' ');
      const clients = INSTALL_CLIENTS.filter((c) => c !== 'generic');
      throw new CliRefusal(
        `${flags} needs a client: with none named, lexicon install only prints the generic configuration and writes nothing`,
        `name the client to write, e.g. lexicon install cursor ${flags} (one of: ${clients.join(', ')})`,
      );
    }
    printGeneric(io, serverPath, lexiconServerEnv(env, cwd));
    return 0;
  }

  if (name === 'claude') {
    const claudeOpts = { ...opts, scope: project ? 'project' : 'user' };
    const claudeDeps = {
      ...(deps.cliDir ? { cliDir: deps.cliDir } : {}),
      // A project-scope install writes the repo's .claude/settings.json (see
      // claudeSettingsPathFor), whatever the home directory.
      // `env`, the environment this install was given, not process.env, as
      // uninstall reads it: a CLAUDE_CONFIG_DIR only the process had sent the
      // hooks to a file the given environment (and uninstall) never names.
      ...(opts.home && !project ? { settingsPath: path.join(claudeConfigDir(env, home), 'settings.json') } : {}),
      ...(opts.home ? { claudeUserConfig: claudeUserConfigPath(env, home) } : {}),
      ...(deps.onWritten ? { onWritten: deps.onWritten } : {}),
      ...(deps.exec ? { exec: deps.exec } : {}),
      env,
    };
    return runInstallClaude({ ...claudeOpts, cwd, applyCommand: installApplyCommand('claude', opts) }, io, claudeDeps);
  }

  const target = targetFor(name, serverPath, { home, cwd, platform, env, project });
  const body = target.format === 'toml' ? codexBlock(target.entry) : jsonSnippet(target.key, target.entry);

  line(io, bold(`1. Add the lexicon MCP server to ${target.label}`));
  // A preview of an entry the file already holds read as work still to do.
  const installed = !opts.apply && (await alreadyInstalled(target));
  if (installed) {
    line(io, `   already installed in ${safePath(target.file)}: the lexicon entry there matches, nothing to write`);
  } else {
    line(io, `   ${opts.apply ? 'merge into' : 'would merge into'} ${safePath(target.file)}:`);
    line(io, indent(body, '   '));
  }
  if (opts.apply) {
    const applied = target.format === 'toml' ? await applyToml(target) : await applyJson(target, installApplyCommand(name, opts));
    const { outcome } = applied;
    deps.onWritten?.(target.file, outcome);
    if (outcome === 'unchanged') {
      line(io, dim(`   ${safePath(target.file)}: lexicon entry already present, nothing changed`));
    } else {
      line(io, green(`   ${outcome} ${safePath(target.file)}: ${target.format === 'toml' ? `[${CODEX_TABLE}]` : `${target.key}.lexicon`}`));
    }
    // The write named its file but not the way back; the rest of the file is
    // the user's, so the undo is the one entry, not the file.
    line(io, dim(`   undo: ${undoEntry(target, applied)}`));
  }
  const caveat = clientCaveat(name, project);
  if (caveat !== undefined) line(io, dim(`   note: ${caveat}`));
  const reload = reloadStepFor(name);
  if (reload !== undefined) line(io, opts.apply ? `   then: ${reload}` : dim(`   after --apply: ${reload}`));
  line(io);

  printExportHint(io, 2, name);
  if (!opts.apply && !installed) {
    line(io);
    line(io, dim(`to write step 1, run: ${installApplyCommand(name, opts)}`));
  }
  return 0;
}

// ---------------------------------------------------------------------------
// install claude: the MCP registration + the settings.json hooks
// ---------------------------------------------------------------------------

export interface InstallClaudeOptions extends CommonOptions {
  apply?: boolean;
  scope?: string;
  /**
   * The command a preview names to perform steps 1 and 2. Default
   * `lexicon install claude [--scope project] --apply`; runInstall passes
   * `installApplyCommand` so the flags the user gave are kept.
   */
  applyCommand?: string;
}

/** What an installer did to one file; reported through `InstallClaudeDeps.onWritten` / `InstallDeps.onWritten`. */
export type InstallOutcome = 'created' | 'updated' | 'unchanged';

export interface InstallClaudeDeps {
  /** Directory containing the built CLI (dist/cli). Default: the package root's dist/cli. */
  cliDir?: string;
  /** Claude settings file. Default ~/.claude/settings.json. */
  settingsPath?: string;
  exec?: (file: string, args: readonly string[]) => string;
  /** Called once per config file touched under `--apply` (setup uses it for its summary). */
  onWritten?: (file: string, outcome: InstallOutcome) => void;
  /** Environment whose LEXICON_PATH / LEXICON_CWD are passed to `claude mcp add -e`, and whose CLAUDE_CONFIG_DIR locates the user settings.json. Default process.env. */
  env?: NodeJS.ProcessEnv;
  /** Claude's plugin registry. Default `plugins/installed_plugins.json` beside `settingsPath`. */
  installedPluginsPath?: string;
  /** Claude's user config (`.claude.json`), read when `claude mcp get` shows a registration at another scope. Default `claudeUserConfigPath(env)`. */
  claudeUserConfig?: string;
}

/**
 * The lexicon plugin's id when Claude Code has it installed or enabled
 * (`findInstalledLexiconPlugin` over settings.json and installed_plugins.json),
 * else undefined. An unreadable file counts as not listing it.
 */
async function installedLexiconPlugin(settingsPath: string, installedPluginsPath: string): Promise<string | undefined> {
  const settings = await readJsonFile(settingsPath);
  const installed = await readJsonFile(installedPluginsPath);
  return findInstalledLexiconPlugin(settings.error === undefined ? settings.value : undefined, installed.error === undefined ? installed.value : undefined);
}

/**
 * The settings.json `install claude` merges its hooks into: the user's
 * (`$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`) at user
 * scope, and the repo's shared `.claude/settings.json` under `cwd` at project
 * scope, beside the `.mcp.json` that `claude mcp add --scope project` writes.
 * Project-scope hooks went to the user's file, so the repo was left with the
 * MCP server only and every other project on the machine got the hooks.
 */
export function claudeSettingsPathFor(scope: 'user' | 'project', cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return scope === 'project' ? path.join(cwd, '.claude', 'settings.json') : path.join(claudeConfigDir(env), 'settings.json');
}

export const CLAUDE_MD_SNIPPET = 'Read the `lexicon://me` resource before interpreting dictated text.';

export async function runInstallClaude(
  opts: InstallClaudeOptions,
  io: IO,
  deps: InstallClaudeDeps = {},
): Promise<number> {
  const scope = opts.scope ?? 'user';
  if (scope !== 'user' && scope !== 'project') {
    throw badScope(scope);
  }
  const settingsPath = deps.settingsPath ?? claudeSettingsPathFor(scope, resolveCwd(opts), deps.env ?? process.env);
  // The plugin already runs the MCP server and both hooks for every session.
  // A user-scope registration on top of it doubled the hook notes on every
  // prompt and added a second `lexicon` server (setup_lexicon from a plugin
  // session asked for exactly that). A project-scope install writes the
  // repo's config for whoever clones it, so it still goes ahead.
  if (scope === 'user') {
    const pluginId = await installedLexiconPlugin(
      settingsPath,
      deps.installedPluginsPath ?? path.join(path.dirname(settingsPath), 'plugins', 'installed_plugins.json'),
    );
    if (pluginId) {
      line(
        io,
        `the lexicon Claude Code plugin (${safe(pluginId)}) already provides the MCP server and the ${HOOK_EVENTS.join(' and ')} hooks, so nothing was ${opts.apply ? 'written' : 'planned'}; ` +
          `to wire Claude Code by hand instead, uninstall it first: claude plugin uninstall ${safe(pluginId)}`,
      );
      return 0;
    }
  }
  // Read before step 1, so a settings.json the hooks cannot go into stops
  // the install before the server is registered.
  if (opts.apply) await readHookSettings(settingsPath, claudeApplyCommand(opts, scope));
  const { server: serverPath, hook: hookPath, bundled } = resolveIntegrationPaths(deps.cliDir);
  // In the directory the install is for: `claude mcp add --scope project`
  // writes that directory's .mcp.json, and ran in the process's own, so
  // `lexicon --cwd <repo> install claude --scope project` registered the
  // server in another project from the one that got the hooks.
  const claudeCwd = resolveCwd(opts);
  const exec = deps.exec ?? ((file: string, args: readonly string[]): string => defaultExec(file, args, { cwd: claudeCwd }));
  let failed = false;

  // 1. MCP server registration ------------------------------------------------
  const serverLaunch = launchFor(serverPath, 'mcp');
  // `-e` goes before `--scope`: it takes several values, so placed right
  // before the server name it would swallow the name as one more.
  const serverEnv = lexiconServerEnv(deps.env ?? process.env, resolveCwd(opts));
  const envArgs = Object.entries(serverEnv ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  const mcpArgs = ['mcp', 'add', ...envArgs, '--scope', scope, 'lexicon', '--', serverLaunch.command, ...serverLaunch.args];
  line(io, bold('1. Register the MCP server'));
  // Arrow, not a bare reference: Array.map passes the index as the second
  // argument, which would land in `platform`.
  line(io, `   claude ${mcpArgs.map((a) => quoteArg(a)).join(' ')}`);
  if (serverLaunch.viaNpx) line(io, dim('   (run from an npx or Claude Code plugin cache, so the config calls npx rather than a path that may be deleted)'));
  else if (bundled) line(io, dim('   (self-contained bundle: no node_modules needed at runtime)'));
  if (opts.apply) {
    if (!serverLaunch.viaNpx && !existsSync(serverPath)) {
      line(io, yellow(`   note: ${safePath(serverPath)} does not exist yet (run npm run build first)`));
    }
    try {
      const out = exec('claude', mcpArgs).trim();
      line(io, green(`   ${out || 'registered'}`));
      line(io, dim(`   undo: claude mcp remove --scope ${scope} lexicon`));
    } catch (err) {
      const message = errorMessage(err);
      if (/already exists/i.test(message)) {
        // `claude mcp add` refuses to overwrite an existing entry. With the same
        // launch that is the idempotent case; one an earlier install wrote from
        // another location (a reinstall, a move to `npm i -g`) is repointed.
        const files = { userConfig: deps.claudeUserConfig ?? claudeUserConfigPath(deps.env ?? process.env), cwd: resolveCwd(opts) };
        if (!(await refreshClaudeRegistration(io, exec, scope, mcpArgs, serverLaunch, files))) failed = true;
        line(io, dim(`   undo: claude mcp remove --scope ${scope} lexicon`));
      } else {
        failed = true;
        line(io, red(`   failed: ${safeMessage(commandFailure(err))}`));
      }
    }
  }
  line(io);

  // 2. UserPromptSubmit + SessionStart hooks ----------------------------------------
  // Quoted per argument: the whole thing is a shell command string in settings.json.
  const hookLaunch = launchFor(hookPath, 'hook');
  const hookCommand = launchCommandLine(hookLaunch);
  const hookTimeout = hookTimeoutFor(hookLaunch);
  line(io, bold(`2. Add the ${HOOK_EVENTS.join(' and ')} hooks`));
  line(io, `   ${opts.apply ? 'merge into' : 'would merge into'} ${safePath(settingsPath)}${scope === 'project' ? ' (project scope: the repo\'s shared settings, read for this project only)' : ''}:`);
  line(io, indent(JSON.stringify(hookConfigFor(hookCommand, hookTimeout, HOOK_EVENTS), null, 2), '   '));
  if (hookLaunch.viaNpx) {
    line(io, dim(`   (npx re-resolves the package each prompt: ~1s, hence the ${hookTimeout}s timeout.`));
    line(io, dim('    npm i -g @ashlr/lexicon, then rerun this, to make it instant.)'));
  }
  if (opts.apply) {
    const read = await readHookSettings(settingsPath, claudeApplyCommand(opts, scope));
    const existed = read.exists;
    const { settings, changed } = mergeHookIntoSettings(read.exists ? read.value : {}, hookCommand, hookTimeout, HOOK_EVENTS);
    if (changed) {
      await explainWrite(settingsPath, () => writeJsonFile(settingsPath, settings, read.exists ? read.text : undefined));
      line(io, green(`   ${existed ? 'updated' : 'created'} ${safePath(settingsPath)}: added ${HOOK_EVENTS.join(' + ')} hooks`));
      deps.onWritten?.(settingsPath, existed ? 'updated' : 'created');
    } else {
      line(io, dim(`   ${safePath(settingsPath)}: hooks already present, nothing changed`));
      deps.onWritten?.(settingsPath, 'unchanged');
    }
    const createdNote = changed && !existed ? ' (this run created the file, so deleting it undoes step 2)' : '';
    line(io, dim(`   undo: delete the lexicon hook entries under ${HOOK_EVENTS.map((e) => `hooks.${e}`).join(' and ')} in ${safePath(settingsPath)}${createdNote}`));
  }
  line(io);

  // 3. CLAUDE.md nudge ----------------------------------------------------------------
  line(io, bold('3. Add to your CLAUDE.md'));
  line(io, `   ${CLAUDE_MD_SNIPPET}`);
  if (opts.apply && !failed) {
    line(io);
    line(io, `then: ${reloadStepFor('claude')}`);
  } else if (!opts.apply) {
    line(io, dim(`   after --apply: ${reloadStepFor('claude')}`));
  }
  if (!opts.apply) {
    line(io);
    const command = claudeApplyCommand(opts, scope);
    line(io, dim(`to perform steps 1 and 2, run: ${command}`));
  }
  return failed ? 1 : 0;
}

/**
 * Claude's settings.json for the hooks. One that does not parse, or parses
 * to something other than an object (`[]`, `null`, a string), is refused
 * naming the file: merging into it replaced the whole file with `{ hooks }`.
 */
/** The command that reruns this Claude install with --apply. */
function claudeApplyCommand(opts: { applyCommand?: string }, scope: string): string {
  return opts.applyCommand ?? `lexicon install claude${scope === 'project' ? ' --scope project' : ''} --apply`;
}

async function readHookSettings(settingsPath: string, rerun: string): Promise<{ exists: false } | { exists: true; value: Record<string, unknown>; text: string }> {
  const read = await readJsonFile(settingsPath);
  if (read.error !== undefined) {
    throw new CliRefusal(
      `could not read ${settingsPath} (${read.error}); it was left as it is and the hooks were not added`,
      `fix that file (its JSON syntax at that line, or its permissions: chmod u+rw <file>), or move it aside if you do not need it, then run again: ${rerun}`,
    );
  }
  if (!read.exists) return { exists: false };
  if (!isRecord(read.value)) {
    const kind = read.value === null ? 'null' : Array.isArray(read.value) ? 'an array' : `a ${typeof read.value}`;
    throw new CliRefusal(
      `${settingsPath} holds ${kind}, not a JSON object, so the hooks cannot be added to it; nothing was changed`,
      `make ${settingsPath} a JSON object (or remove it), then run again: ${rerun}`,
    );
  }
  return { exists: true, value: read.value, text: read.text ?? '' };
}

/**
 * `claude mcp add` said a `lexicon` server is already registered: read it
 * back with `claude mcp get lexicon` and, when it is one an install of this
 * tool wrote (isInstalledLexiconServer) at this scope but with another
 * command or path, replace it (`claude mcp remove`, then the add again) and
 * say what changed. It was always reported as unchanged, so a registration
 * left pointing at an old install location (a deleted checkout, an npx cache)
 * was never refreshed. A matching registration, one at another scope, one this
 * tool did not write and one that cannot be read back are left alone. Returns
 * false only when the refresh was attempted and failed.
 */
async function refreshClaudeRegistration(
  io: IO,
  exec: (file: string, args: readonly string[]) => string,
  scope: 'user' | 'project',
  mcpArgs: readonly string[],
  launch: { command: string; args: string[] },
  files: ClaudeRegistrationFiles,
): Promise<boolean> {
  let got: ClaudeMcpRegistration;
  try {
    got = parseClaudeMcpGet(exec('claude', ['mcp', 'get', 'lexicon']));
  } catch (err) {
    line(io, dim(`   already registered with claude, nothing changed (could not read it back with claude mcp get to compare: ${safeLines(errorMessage(err))})`));
    return true;
  }
  // `claude mcp add` refused because this scope has one, but `claude mcp get`
  // shows the registration that takes precedence (local, then project, then
  // user), so the one at this scope is read from its file instead. Comparing
  // the other one left a stale registration here never repointed.
  const shadow = got.scope !== undefined && got.scope !== scope ? got.scope : undefined;
  if (shadow !== undefined) {
    const own = await readClaudeRegistrationAt(scope, files);
    if (!own) {
      const why = own === undefined ? `${safePath(claudeRegistrationFile(scope, files))} could not be read to compare` : `claude mcp get shows the ${shadow}-scope one`;
      line(io, dim(`   already registered with claude at ${scope} scope, nothing changed (${why})`));
      return true;
    }
    got = own;
  }
  const shadowNote = (): void => {
    if (shadow !== undefined) {
      line(io, dim(`   note: a ${shadow}-scope lexicon registration takes precedence over the ${scope}-scope one here; to use this one: claude mcp remove --scope ${shadow} lexicon`));
    }
  };
  const wanted = launch.args.join(' ');
  if (got.command === undefined || got.args === undefined) {
    line(io, dim('   already registered with claude, nothing changed (claude mcp get did not show its command to compare)'));
    return true;
  }
  if (got.command === launch.command && got.args === wanted) {
    line(io, dim('   already registered with claude, nothing changed'));
    shadowNote();
    return true;
  }
  const old = safePath(`${got.command} ${got.args}`.trim());
  if (!isInstalledLexiconServer(got.command, got.args)) {
    line(io, yellow(`   a "lexicon" server that lexicon install did not write is registered with claude (${old}); left as it is`));
    line(io, dim(`   to replace it: claude mcp remove --scope ${scope} lexicon, then run this again`));
    return true;
  }
  try {
    exec('claude', ['mcp', 'remove', '--scope', scope, 'lexicon']);
  } catch (err) {
    line(io, red(`   failed: the registration points at ${old}; could not remove it to repoint it: ${safeMessage(commandFailure(err))}`));
    return false;
  }
  try {
    exec('claude', mcpArgs);
  } catch (err) {
    line(io, red(`   failed: removed the old registration (${old}) but could not add the new one: ${safeMessage(commandFailure(err))}`));
    line(io, `   run: claude ${mcpArgs.map((a) => quoteArg(a)).join(' ')}`);
    return false;
  }
  line(io, green(`   repointed lexicon: ${old} -> ${safePath(`${launch.command} ${wanted}`)}`));
  shadowNote();
  return true;
}

/**
 * Quote one argument of the printed `claude mcp add ...` line.
 *
 * Windows quotes as PowerShell does (`powerShellWord`), like every other
 * command lexicon prints there: a backslash is the path separator, not an
 * escape, so a path stays bare, and a quoted one is single-quoted so a `$`
 * in a directory name is not read as a variable. The hook command in
 * settings.json is not typed into a terminal and keeps launchCommandLine's
 * double quotes.
 */
function quoteArg(s: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return powerShellWord(s);
  return /[\s"'$`\\]/.test(s) ? `"${s.replace(/(["\\$`])/g, '\\$1')}"` : s;
}

/** A client whose only MCP config is the user-level one was asked for a repo-level install. */
function noProjectConfig(client: string): CliRefusal {
  return new CliRefusal(
    `${client} has no project-level MCP config; nothing was changed`,
    `drop --project to use its user-level config: lexicon install ${client} --apply`,
  );
}

/** A `--scope` value that is neither `user` nor `project`. */
function badScope(scope: string): CliRefusal {
  return new CliRefusal(
    `--scope must be "user" or "project" (got "${scope}")`,
    'pass --scope user for your own config, or --scope project for the repo-level file',
  );
}
