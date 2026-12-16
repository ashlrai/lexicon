/**
 * `lexicon doctor`: one pass over everything that has to line up for dictation
 * to work -- the lexicon files themselves, the Claude registration, the
 * clipboard backend, the voice toolchain, the login service -- reported as a
 * list of checks. `runDoctorReport` returns the structured report (the MCP
 * `lexicon_doctor` tool returns it verbatim); `runDoctor` renders it.
 */
import { type CompanionResult, type CompanionRunner, companionCheckMessage, detectCompanions, makeCompanionRunner } from './companions.js';
import { existsSync, promises as fs } from 'node:fs';
import { homeDir } from '../util/xdg.js';
import path from 'node:path';
import { detectClipboardBackend } from '../daemon/clipboard-backends.js';
import { DEFAULT_MODEL, resolveModel } from '../voice/models.js';
import { WHISPER_BIN_NAMES, installHint } from '../voice/process.js';
import { findOnPathSync, locateToolSync } from '../util/which.js';
import { isRecord } from '../util/record.js';
import { parseJsonc } from '../util/jsonc.js';
import { readDoctorConfigJson, readDoctorConfigText } from './doctor-config-read.js';
import { errorCode, errorMessage } from '../util/errors.js';
import { checkPhantomPresence } from './phantom-presence.js';
import { packageVersion } from '../util/package.js';
import {
  INDEX_CACHE_FILE_NAME,
  PendingFileError,
  getHitsPath,
  getTrustPath,
  hitsRegistryProblem,
  indexCacheProblem,
  isTrusted,
  pendingPathFor,
  readLexiconFile,
  readPending,
  resolvePaths,
  spellingKey,
  trustRegistryProblem,
} from '../core/index.js';
import { readServeConfigResult } from '../serve/config.js';
import { configPathFor } from './cmd-install.js';
import { findGitRoot } from './setup/detect.js';
import { cliCommand } from '../util/cli-hint.js';
import type { LexiconFile, Term, TermScope } from '../core/index.js';
import {
  HOOK_EVENTS,
  claudeConfigDir,
  defaultExec,
  defaultExecAsync,
  findInstalledLexiconPlugin,
  settingsHasLexiconHook,
} from './claude-settings.js';
import {
  SYSTEMD_UNIT_NAME,
  launchAgentPath,
  programPathFromPlist,
  programPathFromTaskXml,
  programPathFromUnit,
  scheduledTaskName,
  serveLabel,
  systemdUnitPath,
} from './serve-paths.js';
import { dim, green, line, plural, red, resolveCwd, safeMessage, yellow } from './io.js';
import type { CommonOptions, IO } from './io.js';
import { collapseWhitespace } from '../util/text.js';

/** Obvious English words that make terrible aliases (they'd fire constantly). */
const COMMON_WORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'any', 'can', 'had', 'her', 'was', 'one',
  'our', 'out', 'has', 'his', 'how', 'its', 'may', 'new', 'now', 'old', 'see', 'way', 'who', 'did',
  'get', 'let', 'say', 'she', 'too', 'use', 'off', 'ash', 'sauce', 'with', 'this', 'that', 'from',
  'they', 'have', 'been', 'will', 'what', 'when', 'your', 'there', 'their', 'about', 'which', 'time',
  'like', 'just', 'over', 'also', 'into', 'some', 'than', 'then', 'them', 'well', 'were', 'more',
]);

/** Clients whose MCP registration lives in a config file `lexicon install` writes. */
const FILE_CLIENTS = ['codex', 'cursor', 'windsurf', 'gemini', 'claude-desktop', 'vscode'] as const;

function declaresTransport(entry: unknown): boolean {
  if (!isRecord(entry) || entry.enabled === false || entry.disabled === true) return false;
  if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') return false;
  if (entry.disabled !== undefined && typeof entry.disabled !== 'boolean') return false;
  if (entry.command !== undefined) {
    return typeof entry.command === 'string' && entry.command.trim() !== '' && entry.url === undefined
      && (entry.type === undefined || entry.type === 'stdio')
      && (entry.args === undefined || (Array.isArray(entry.args) && entry.args.every((arg) => typeof arg === 'string')));
  }
  return typeof entry.url === 'string' && entry.url.trim() !== '' && entry.args === undefined
    && (entry.type === undefined || entry.type === 'http' || entry.type === 'sse');
}

/**
 * Whether `claude mcp list` output names a server called exactly `lexicon`
 * (`lexicon: <command> - <status>`), or a plugin's (`plugin:<plugin>:lexicon:
 * ...`). Any mention of the word passed before, so a `lexicon-foo` server, or
 * a path holding "lexicon" in another server's command, read as registered.
 */
function claudeListsLexiconServer(out: string): boolean {
  return out.split(/\r?\n/).some((row) => /^(?:plugin:[^:\s]+:)?lexicon:(?:\s|$)/.test(row.trim()));
}

/**
 * One warning per state file beside the global lexicon that exists but
 * cannot be used, naming the file, what it costs and the fix: `serve.json`
 * (readServeConfigResult), `hits.json` (hitsRegistryProblem),
 * `pending-aliases.yaml` (readPending) and the index cache
 * (indexCacheProblem). A missing file is fine for all four.
 */
async function stateFileWarnings(globalPath: string, opts: { cwd: string; env: NodeJS.ProcessEnv; home: string }): Promise<string[]> {
  const out: string[] = [];
  const serve = await readServeConfigResult(opts);
  if (serve.status === 'unusable') {
    out.push(`serve.json ${serve.reason} (the local API and its paired clients need a usable one): ${serve.path}`);
  }
  const hits = await hitsRegistryProblem(opts);
  if (hits !== undefined) {
    out.push(
      `hits.json ${hits}, so every term reads as never used and new hits are not counted ` +
        `(fix it, or move it aside to start the counts over): ${getHitsPath(opts)}`,
    );
  }
  const pendingFile = pendingPathFor(globalPath);
  try {
    await readPending(pendingFile);
  } catch (err) {
    // PendingFileError names the file itself; a read error does not.
    const why = err instanceof PendingFileError ? errorMessage(err).replace(`${pendingFile} `, '') : `cannot be read (${errorCode(err) ?? errorMessage(err)})`;
    out.push(`pending corrections queue ${why}, so lexicon pending cannot list it and new corrections are not queued (fix it, or move it aside): ${pendingFile}`);
  }
  const cache = await indexCacheProblem(globalPath);
  if (cache !== undefined) {
    out.push(
      `index cache ${cache}, so ${cache === 'is not a file' || cache.startsWith('cannot be read') ? 'each match builds the index again' : 'the next match builds the index again'} ` +
        `(delete it; lexicon writes a new one): ${path.join(path.dirname(globalPath), INDEX_CACHE_FILE_NAME)}`,
    );
  }
  return out;
}

function withoutTomlComment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote !== undefined) {
      if (quote === '"' && ch === '\\') i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '#') return line.slice(0, i).trimEnd();
    else if (ch === '"' || ch === "'") quote = ch;
  }
  return line;
}

/** Scan real table/body lines, ignoring comments and quoted value continuations. */
function codexDeclaration(text: string): Record<string, unknown> | undefined {
  let quote: string | undefined;
  let active = false;
  let entry: Record<string, unknown> | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (quote === undefined) {
      if (/^\s*\[/.test(line)) {
        active = /^\s*\[\s*mcp_servers\s*\.\s*(?:lexicon|"lexicon"|'lexicon')\s*\]\s*(#.*)?$/.test(line);
        if (active) {
          if (entry) return undefined; // Duplicate declarations are ambiguous.
          entry = {};
        }
      } else if (active) {
        const field = /^\s*("(?:[^"\\]|\\.)*"|'[^'\r\n]*'|[A-Za-z0-9_-]+)\s*=\s*(.*?)\s*$/.exec(line);
        if (field && entry) {
          let key: string;
          try {
            key = field[1].startsWith('"') ? JSON.parse(field[1]) as string
              : field[1].startsWith("'") ? field[1].slice(1, -1) : field[1];
          } catch {
            return undefined;
          }
          if (['command', 'url', 'args', 'type', 'enabled', 'disabled'].includes(key)) {
            if (Object.hasOwn(entry, key)) return undefined;
            const raw = withoutTomlComment(field[2]).trim();
            // Install emits JSON-compatible basic strings/arrays. Literal strings
            // are also conventional TOML. Unknown transport syntax is not proof
            // of a usable declaration; other config fields remain opaque.
            const literal = /^'([^'\r\n]*)'\s*(?:#.*)?$/.exec(raw);
            try {
              entry[key] = literal ? literal[1] : JSON.parse(raw) as unknown;
            } catch {
              return undefined;
            }
          }
        }
      }
    }
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote !== undefined) {
        if (quote.startsWith('"') && ch === '\\') { i++; continue; }
        if (line.startsWith(quote, i)) {
          const closing = quote[0];
          i += quote.length - 1;
          // TOML permits one/two quotes immediately before a triple delimiter.
          if (quote.length === 3) while (line[i + 1] === closing) i++;
          quote = undefined;
        }
      } else if (ch === '#') break;
      else if (ch === '"' || ch === "'") {
        quote = line.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
        i += quote.length - 1;
      }
    }
  }
  return quote === undefined ? entry : undefined;
}

/** What to do about a Claude config file doctor could not read or parse. */
const UNCONFIRMED_FIX = '; fix the JSON in that file or restore it from a backup, then run lexicon doctor again';

/** Configuration metadata only; does not prove a client is present or connected. */
export function registersLexicon(client: (typeof FILE_CLIENTS)[number], text: string): boolean {
  if (client === 'codex') return declaresTransport(codexDeclaration(text));
  try {
    const cfg: unknown = parseJsonc(text);
    if (!isRecord(cfg)) return false;
    const servers = client === 'vscode' ? cfg.servers : cfg.mcpServers;
    return isRecord(servers) && declaresTransport(servers.lexicon);
  } catch {
    return false;
  }
}

function parsesAsJson(text: string): boolean {
  try {
    parseJsonc(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * The repo-level Claude settings files doctor reads for the lexicon hooks:
 * `.claude/settings.json` and `.claude/settings.local.json` in `cwd` and, when
 * `cwd` is below it, at the git root, in that order.
 */
export function projectSettingsCandidates(cwd: string): string[] {
  const dirs = [path.resolve(cwd)];
  const root = findGitRoot(cwd, existsSync);
  if (root !== undefined && path.resolve(root) !== dirs[0]) dirs.push(path.resolve(root));
  return dirs.flatMap((dir) => [path.join(dir, '.claude', 'settings.json'), path.join(dir, '.claude', 'settings.local.json')]);
}

export interface DoctorDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Run a binary and return stdout; must throw on failure. */
  exec?: (file: string, args: readonly string[]) => string;
  /** Claude settings file. Default ~/.claude/settings.json. */
  settingsPath?: string;
  /**
   * Repo-level Claude settings (`install claude --scope project`). When set, the only project file read;
   * default `projectSettingsCandidates(cwd)` (settings.json and settings.local.json in cwd and at the git root).
   */
  projectSettingsPath?: string;
  /** Claude's plugin registry. Default ~/.claude/plugins/installed_plugins.json. */
  installedPluginsPath?: string;
  /** Default home for lexicon/client/service paths; explicit env/path overrides still apply. */
  home?: string;
  /** Numeric uid for `launchctl print gui/<uid>/<label>`. Default process.getuid(). */
  uid?: number;
  /** Runs `<tool> --ashlr-handshake --json` for the companions check (tests inject a stand-in). */
  companionRunner?: CompanionRunner;
}

export type DoctorLevel = 'ok' | 'fail' | 'warn' | 'info';

export interface DoctorCheck {
  level: DoctorLevel;
  /** Unsanitized: quotes paths, canonicals, aliases and error text. Renderers apply `safeMessage`. */
  message: string;
}

/** Structured `lexicon doctor` result; `runDoctor` renders it, the MCP `lexicon_doctor` tool returns it as JSON. */
export interface DoctorReport {
  /** True when no check is at level `fail`. */
  ok: boolean;
  /**
   * True when configuration declares an integration for this user: a
   * lexicon that exists and has at least one term, wired into at least one
   * agent. It does not prove a live client connection. `ok` is not readiness, because
   * a lexicon with no terms and no integration has nothing to fail.
   */
  ready: boolean;
  /** One sentence describing the state, safe to relay to the user verbatim. */
  summary: string;
  /**
   * The single most useful thing to do next, as one line. Always present:
   * when there is nothing to fix it says so and names the way to use the
   * thing instead. A caller that shows the user only `summary` and
   * `nextStep` has told them everything that matters.
   */
  nextStep: string;
  /**
   * Present exactly when `ok` is false: the message of the first `fail`
   * check, so the report carries `ok`, `error` and `nextStep` like every
   * other failing `--json` document.
   */
  error?: string;
  checks: DoctorCheck[];
  paths: {
    global: string;
    project?: string;
    /** Trust registry next to the global lexicon. */
    trust: string;
    /** Claude Code settings.json that was inspected for hooks. */
    settings: string;
    /** Repo-level Claude Code settings.json (<cwd>/.claude/settings.json) that was inspected for hooks. */
    projectSettings?: string;
    /** Every repo-level settings file read for the hooks (projectSettingsCandidates), user settings.json excluded. */
    projectSettingsFiles?: string[];
    /** Claude Code plugin registry that was inspected. */
    installedPlugins: string;
  };
  versions: {
    lexicon: string;
    node: string;
    platform: NodeJS.Platform;
  };
  /** Companion tools read through `--ashlr-handshake` (additive; info only). */
  companions?: CompanionResult[];
}


interface LoginServiceProbe {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  exec: (file: string, args: readonly string[]) => string;
  home: string;
  uid?: number;
}

const SERVE_REINSTALL_HINT = 'run: lexicon serve --uninstall && lexicon serve --install';

/**
 * One check for the `lexicon serve` login service. darwin: `launchctl print
 * gui/<uid>/<label>` (loaded when it exits 0) and the plist's program path;
 * linux: `systemctl --user is-active lexicon-serve.service` and the unit's
 * ExecStart path. A loaded service whose program file is missing is a `fail`
 * (it crash-loops under KeepAlive and nothing listens on the port); a service
 * file that exists but is not loaded is a `warn`; no service is an `info`.
 */
export async function checkLoginService(probe: LoginServiceProbe): Promise<DoctorCheck> {
  const { platform, env, exec, home } = probe;
  let loaded = false;
  let file: string | undefined;
  let program: string | undefined;
  let name: string;
  if (platform === 'darwin') {
    name = `login service ${serveLabel(env)}`;
    const uid = probe.uid ?? process.getuid?.() ?? 501;
    try {
      exec('launchctl', ['print', `gui/${uid}/${serveLabel(env)}`]);
      loaded = true;
    } catch {
      loaded = false;
    }
    file = launchAgentPath(home, env);
  } else if (platform === 'linux') {
    name = `login service ${SYSTEMD_UNIT_NAME}`;
    try {
      loaded = exec('systemctl', ['--user', 'is-active', SYSTEMD_UNIT_NAME]).trim() === 'active';
    } catch {
      loaded = false;
    }
    file = systemdUnitPath(home, env);
  } else if (platform === 'win32') {
    // No file on disk: a Scheduled Task lives in the Task Scheduler store, so
    // `/Query /XML` is both the "is it registered" probe and the only way to
    // read back the program it runs.
    const taskName = scheduledTaskName(env);
    name = `login service ${taskName}`;
    let xml: string | undefined;
    try {
      xml = exec('schtasks', ['/Query', '/TN', taskName, '/XML']);
      loaded = true;
    } catch {
      loaded = false;
    }
    if (xml !== undefined) program = programPathFromTaskXml(xml);
    if (!loaded) {
      return { level: 'info', message: 'no login service installed (optional; keeps the local API up: lexicon serve --install)' };
    }
    if (program !== undefined && !existsSync(program)) {
      return { level: 'fail', message: `${name} points at a missing file: ${program} (${SERVE_REINSTALL_HINT})` };
    }
    return { level: 'ok', message: `${name} is registered and runs at logon` };
  } else {
    return { level: 'info', message: `login service is not automated on ${platform}; run \`lexicon serve\` from your session startup instead` };
  }
  let fileExists = false;
  /** Why a service file that is there could not be read (EACCES, EISDIR); undefined when it was read or is absent. */
  let unreadable: string | undefined;
  try {
    const text = await fs.readFile(file, 'utf8');
    fileExists = true;
    program = platform === 'darwin' ? programPathFromPlist(text) : programPathFromUnit(text);
  } catch (err) {
    fileExists = false;
    const code = errorCode(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') unreadable = code ?? errorMessage(err);
  }
  if (unreadable !== undefined) {
    // Read as missing, a file that is there was reported as no service at
    // all, or as a loaded one with "no service file at" its own path.
    return {
      level: 'warn',
      message: `${name} file cannot be read (${unreadable}), so the program it runs was not checked (${SERVE_REINSTALL_HINT}): ${file}`,
    };
  }
  if (!loaded && !fileExists) {
    return { level: 'info', message: 'no login service installed (optional; keeps the local API up: lexicon serve --install)' };
  }
  if (program !== undefined && !existsSync(program)) {
    return { level: 'fail', message: `${name} points at a missing file: ${program} (${SERVE_REINSTALL_HINT})` };
  }
  if (!loaded) {
    return { level: 'warn', message: `${name} is installed at ${file} but not loaded (${SERVE_REINSTALL_HINT})` };
  }
  if (!fileExists) {
    // The label is loaded in this login session, but not from the file we were
    // told to inspect, so we cannot say it is ours or that it is healthy. A
    // green tick here claims more than we know -- and reads, to someone who
    // never installed a service, as though setup had installed one anyway.
    // Meaning first: `safe()` caps a rendered check at 200 characters, and the
    // path is the long, skippable part.
    return { level: 'info', message: `${name} is loaded, but not from this install (${SERVE_REINSTALL_HINT}; no service file at ${file})` };
  }
  return { level: 'ok', message: `${name} loaded${program !== undefined ? ` (${program} exists)` : ''}` };
}

/** A lexicon file that exists but could not be read: the path, its scope, and why. */
interface UnreadableLexicon {
  path: string;
  scope: TermScope;
  /** The error from `readLexiconFile`, already naming the file. */
  error: string;
  /**
   * `parse` for a file that was read but does not parse or validate (the fix
   * is `lexicon edit`), `read` for one that could not be read at all (store.ts
   * `Cannot read lexicon at <path>: ...`, a LEXICON_PATH under a file or a
   * permission error), where an editor cannot help and the path is the fix.
   */
  kind: 'parse' | 'read';
}

/** Which kind of unreadable a `readLexiconFile` error is. */
function unreadableKind(error: string): UnreadableLexicon['kind'] {
  return /^Cannot read lexicon at /.test(error) ? 'read' : 'parse';
}

/** The fix for a lexicon that cannot be read, scoped: only the global file is chosen by LEXICON_PATH. */
function readFix(scope: TermScope): string {
  return scope === 'global'
    ? 'make that path readable or point LEXICON_PATH at a file in an existing directory (or unset it)'
    : 'make that path readable';
}

/**
 * The parse error with the "... at <path>: " preamble removed and folded onto
 * one line, so `summary` stays one relayable sentence. Both store.ts messages
 * ("Failed to parse lexicon YAML at X: ..." and "Invalid lexicon at X: ...")
 * open by naming the file, and the summary is about that file already;
 * repeating an absolute path here would spend the whole 200-character display
 * budget on something the check line and `nextStep` also carry. Zod's
 * "Invalid lexicon:" errors are a bulleted list, so the cap keeps the first
 * bullets, which are the ones that say where to look.
 */
function parseReason(error: string, filePath: string, max = 110): string {
  const marker = `${filePath}: `;
  const at = error.lastIndexOf(marker);
  const body = at >= 0 ? error.slice(at + marker.length) : error;
  const flat = body.replace(/\s*\n\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** `lexicon edit`, with the flag that opens the file that is actually broken. */
function editCommand(scope: TermScope): string {
  return scope === 'project' ? 'lexicon edit --project' : 'lexicon edit';
}

/**
 * Who reads `nextStep`. `cli` names `lexicon` commands; `mcp` (the
 * `lexicon_doctor` tool) names the MCP tool that does the same thing and the
 * npx form of any command only the user can run, since a plugin-only user has
 * no `lexicon` on PATH.
 */
export type DoctorAudience = 'cli' | 'mcp';

/**
 * What an agent does instead of running `commands` (one or more `lexicon ...`
 * commands joined by `&&`): installing a client is the `install_client` tool,
 * creating the lexicon is `setup_lexicon`, trusting the project file is
 * `trust_project`, and anything else is a command the user runs, named with
 * its npx form. A clause without parentheses, so it reads inside one.
 */
function mcpCommandHint(commands: string): string {
  const install = /^lexicon install (\S+) --apply$/.exec(commands);
  if (install) return `call install_client with client "${install[1]}"; it previews first, apply: true once the user confirms`;
  if (commands === 'lexicon setup' || commands === 'lexicon init') return 'call setup_lexicon; it previews first, apply: true once the user confirms';
  if (commands === 'lexicon trust') return 'call trust_project with action "trust", which asks the user directly';
  const steps = commands.split(/\s*&&\s*/).map((c) => cliCommand(c.replace(/^lexicon /, '')));
  return `ask the user to run ${steps.join(', then ')}`;
}

/**
 * Rewrites the `(run: lexicon ...)` hint a failing check ends with for an
 * agent, and the other places a check names a `lexicon` command
 * (`then run: lexicon trust`, `run lexicon trust again`, `run \`lexicon
 * serve\``, `keeps the local API up: lexicon serve --install`), so a
 * plugin-only user's agent is never handed a bare command. Every check
 * message goes through it for the `mcp` audience.
 */
function mcpRunHints(message: string): string {
  // One pass, so a rewritten hint ("ask the user to run `lexicon ...`") is never rewritten again.
  return message.replace(
    /\(run: (lexicon [^)]+)\)|\brun:? `?(lexicon [^)`;]+?)`?(?: again)?(?=[)`;]|$)|: (lexicon serve --install)(?=\))/g,
    (_all, paren: string | undefined, inline: string | undefined, bare: string | undefined) =>
      paren !== undefined
        ? `(${mcpCommandHint(paren)})`
        : inline !== undefined
          ? mcpCommandHint(inline)
          : `: ${cliCommand((bare ?? '').replace(/^lexicon /, ''))}`,
  );
}

/**
 * Turns the check list into the three fields a caller can act on without
 * reading it: `ready`, one sentence, and one next step.
 *
 * The ordering of `nextStep` is the order a human would fix things in --
 * there is no point registering a client for a lexicon with no terms, and no
 * point adding terms the agent will never see. The first unmet condition
 * wins; everything else waits for the next run.
 */
/**
 * The next step for a project lexicon that is not merged (untrusted or changed).
 * The terminal one names the command alone: `trust_project` is an MCP tool a
 * person at a shell cannot call, and `lexicon trust` prints the preview itself.
 */
const TRUST_NEXT_STEP_CLI = 'Review the project lexicon and trust it: lexicon trust  (it lists the terms and asks before it pins the file)';
const TRUST_NEXT_STEP_MCP =
  'Review the project lexicon (trust_project with action "status"), then call trust_project with action "trust", ' +
  `which asks the user directly, or ask them to run ${cliCommand('trust')} in a terminal in that repo`;

function summarize(
  checks: readonly DoctorCheck[],
  state: {
    terms: number;
    wired: boolean;
    untrustedProject: boolean;
    skippedProjectTerms: number;
    unreadable: readonly UnreadableLexicon[];
    /** `trust.json` when it cannot be used (trustRegistryProblem), with why. */
    brokenTrust?: { path: string; problem: string };
  },
  audience: DoctorAudience = 'cli',
): { ready: boolean; summary: string; nextStep: string } {
  const mcp = audience === 'mcp';
  const fails = checks.filter((c) => c.level === 'fail');
  const warns = checks.filter((c) => c.level === 'warn');
  const counts = `${state.terms} term${state.terms === 1 ? '' : 's'}`;

  // A file that exists but will not parse is not "not set up yet": it has
  // terms, `lexicon setup` cannot repair it, and running setup exits 0 having
  // done nothing. Saying so first, with the file and the parse error, is the
  // difference between a dead end and a two-minute fix.
  if (state.unreadable.length > 0) {
    const first = state.unreadable[0];
    const second = state.unreadable[1];
    const alsoProject = second
      ? second.kind === 'read'
        ? ' The project lexicon cannot be read either.'
        : ' The project lexicon does not parse either.'
      : '';
    // A file that could not be read at all (a LEXICON_PATH under a file, a
    // permission error) has no parse error to fix: an editor opens an empty
    // buffer or fails the same way, so the next step is the path itself.
    if (first.kind === 'read') {
      return {
        ready: false,
        summary:
          `The ${first.scope} lexicon cannot be read, so no corrections are happening: ` +
          `${parseReason(first.error, first.path)}${alsoProject}`,
        nextStep: mcp
          ? `Ask the user to ${readFix(first.scope)}, then call lexicon_doctor again ` +
            `(setup_lexicon will not repair this). The path is ${first.path}`
          : `${readFix(first.scope).replace(/^m/, 'M')}, then run: lexicon doctor  ` +
            `(lexicon setup will not repair this). The path is ${first.path}`,
      };
    }
    return {
      ready: false,
      summary:
        `The ${first.scope} lexicon exists but does not parse, so no corrections are happening: ` +
        `${parseReason(first.error, first.path)}${alsoProject}`,
      // Command first, path second: a rendered line is capped at 200
      // characters and an absolute path can use most of that, so what gets
      // cut has to be the part the check list already showed.
      nextStep: mcp
        ? `Ask the user to open it and fix the parse error: ${cliCommand(editCommand(first.scope).replace(/^lexicon /, ''))} ` +
          `(setup_lexicon will not repair this). The file is ${first.path}`
        : `Open it and fix the parse error: ${editCommand(first.scope)}  ` +
          `(lexicon setup will not repair this). The file is ${first.path}`,
    };
  }
  // A project file reads as untrusted because the registry itself is
  // broken: `lexicon trust` refuses to write over it, so trusting is not
  // the way on. Fixing the registry is.
  if (state.brokenTrust && state.untrustedProject) {
    const { path: file, problem } = state.brokenTrust;
    return {
      ready: false,
      summary: `The trust registry ${problem}, so this repo's project lexicon reads as untrusted and is not merged.`,
      nextStep: mcp
        ? `Ask the user to fix the JSON in ${file}, or move it aside, then call trust_project with action "trust" (trusting fails until then)`
        : `Fix the JSON in ${file}, or move it aside, then run: lexicon trust  (it refuses to write over the broken file)`,
    };
  }
  // Empty except for a project file this user has not trusted: the terms
  // exist, they are just not merged. `lexicon setup` and `lexicon add` both
  // leave them unmerged, so the way on is trust, and saying "not set up yet"
  // sent a team member to build a lexicon the repo already gives them.
  if (state.terms === 0 && state.untrustedProject && state.skippedProjectTerms > 0) {
    const skipped = `${state.skippedProjectTerms} term${state.skippedProjectTerms === 1 ? '' : 's'}`;
    return {
      ready: false,
      summary: `Lexicon has no terms it applies: this repo's project lexicon (${skipped}) is not trusted, so it is not merged and nothing will be corrected.`,
      nextStep: mcp ? TRUST_NEXT_STEP_MCP : TRUST_NEXT_STEP_CLI,
    };
  }
  // Wired up but empty: setup already ran (with no git user.name and no
  // --person or --company it seeds nothing), so sending the user back to
  // setup goes round in a circle. Adding a term is what is missing.
  if (state.terms === 0 && state.wired) {
    return {
      ready: false,
      summary: 'Lexicon is wired up to an agent but has no terms yet, so nothing will be corrected.',
      nextStep: mcp
        ? 'Ask the user how their company, product and own name are spelled, then call add_term for each (list_packs offers starter packs of common names)'
        : 'Add a term: lexicon add "Ashlr.AI" Ashler  (or lexicon setup --person "Your Name" --company "Your Co" to seed your own names)',
    };
  }
  if (state.terms === 0) {
    return {
      ready: false,
      summary: 'Lexicon is not set up yet: there are no terms, so nothing will be corrected.',
      nextStep: mcp
        ? `Offer setup: call setup_lexicon (it previews first; apply: true once the user confirms), or the user can run ${cliCommand('setup')}`
        : 'Run: lexicon setup',
    };
  }
  if (fails.length > 0) {
    return {
      ready: false,
      summary: `Lexicon has ${counts} but ${fails.length} check${fails.length === 1 ? '' : 's'} failed: ${fails[0].message}`,
      // Every failing message ends in its own "(run: ...)" hint, so the first
      // failure carries its fix with it (for `mcp`, already rewritten by
      // runDoctorReport along with every other check).
      nextStep: `Fix the first failure: ${fails[0].message}`,
    };
  }
  if (!state.wired) {
    return {
      ready: false,
      summary: `Lexicon has ${counts}, but no agent is wired up to use them yet.`,
      nextStep: mcp
        ? 'Offer to register it: call install_client with the client the user uses (it previews first; apply: true once they confirm), ' +
          'or setup_lexicon, which detects every client they have'
        : 'Run: lexicon install claude --apply  (or: lexicon setup, which detects every client you have)',
    };
  }
  if (state.untrustedProject) {
    return {
      ready: true,
      summary: `Lexicon is set up with ${counts}. This repo has a project lexicon that has not been trusted, so it is not merged.`,
      nextStep: mcp ? TRUST_NEXT_STEP_MCP : TRUST_NEXT_STEP_CLI,
    };
  }
  return {
    ready: true,
    summary: `Lexicon is configured: ${counts}, with an agent integration declared${warns.length > 0 ? `, with ${warns.length} optional item${warns.length === 1 ? '' : 's'} not configured` : ''}.`,
    nextStep: 'Nothing to fix in the configuration. Dictate a sentence with one of your names to verify the client applies it.',
  };
}

/** Check messages quote paths, canonicals, aliases and error text, so the whole message is sanitized here. */
function renderCheck(c: DoctorCheck): string {
  const message = safeMessage(c.message);
  switch (c.level) {
    case 'ok':
      return `${green('✓')} ${message}`;
    case 'fail':
      return `${red('✗')} ${message}`;
    case 'warn':
      return `${yellow('!')} ${message}`;
    default:
      return `${dim('·')} ${message}`;
  }
}

/** Prints a report the way `lexicon doctor` always has: one line per check, a blank line, then the verdict. Returns the exit code. */
export function renderDoctorReport(report: DoctorReport, io: IO): number {
  for (const c of report.checks) line(io, renderCheck(c));
  const failures = report.checks.filter((c) => c.level === 'fail').length;
  line(io);
  line(io, failures === 0 ? green('all checks passed') : red(`${failures} check${failures === 1 ? '' : 's'} failed`));
  // The two lines that matter, after the thirty that might: the same
  // `summary` and `nextStep` the MCP tool hands a model, so the terminal and
  // the agent never tell the user different things.
  line(io, safeMessage(report.summary));
  // nextStep quotes check messages, which quote paths, canonicals and aliases
  // from a project file this user may not have written, so it is sanitized
  // like everything else. Each nextStep leads with its command for that
  // reason: the cap can only eat the detail, never the fix.
  const nextStep = safeMessage(report.nextStep);
  line(io, report.ready && failures === 0 ? dim(nextStep) : yellow(nextStep));
  return failures === 0 ? 0 : 1;
}

export interface DoctorCliOptions extends CommonOptions {
  /** Print the report as JSON: the object the MCP `lexicon_doctor` tool returns. */
  json?: boolean;
}

/**
 * The shared `ashlr.doctor` v1 wrapper (ashlr-stack docs/ashlr-handshake.md,
 * "Doctor JSON") for `lexicon doctor --json`. Additive: every report field
 * stays, each check keeps `level` and `message` and gains `status` and
 * `summary`, and the exit code is unchanged. Any `fail` check is fail, else
 * any `warn` is warn; `native_status` is `ok` or `failed` from `report.ok`.
 */
export function withDoctorEnvelope(report: DoctorReport) {
  const checks = report.checks.map((c) => ({ ...c, status: c.level, summary: c.message }));
  const status = checks.some((c) => c.level === 'fail') ? 'fail' : checks.some((c) => c.level === 'warn') ? 'warn' : 'ok';
  return {
    ...report,
    kind: 'ashlr.doctor' as const,
    schemaVersion: 1 as const,
    schema_version: 1 as const,
    tool: 'lexicon',
    status,
    native_status: report.ok ? 'ok' : 'failed',
    checks,
  };
}

export async function runDoctor(opts: DoctorCliOptions, io: IO, deps: DoctorDeps = {}): Promise<number> {
  const report = await runDoctorReport(opts, deps);
  if (opts.json) {
    // Same exit code as the text report, so `doctor --json` still gates a script.
    line(io, JSON.stringify(withDoctorEnvelope(report), null, 2));
    return report.checks.some((c) => c.level === 'fail') ? 1 : 0;
  }
  return renderDoctorReport(report, io);
}

/**
 * Runs every doctor check and returns them as data (no output). `runDoctor`
 * is this plus rendering; the MCP server hands the report to the model as is.
 */
export interface DoctorReportOptions extends CommonOptions {
  /** Who `nextStep` is phrased for. Default `cli`; the MCP `lexicon_doctor` tool passes `mcp`. */
  audience?: DoctorAudience;
}

export async function runDoctorReport(opts: DoctorReportOptions, deps: DoctorDeps = {}): Promise<DoctorReport> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const home = deps.home ?? homeDir();
  const exec = deps.exec ?? defaultExec;
  const cwd = resolveCwd(opts);
  // `claude mcp list` is by far the slowest probe (about 300 ms of a 380 ms
  // run), so with the real exec it starts now and runs while the lexicon files
  // and settings are read. An injected exec stays synchronous, at its call site.
  const claudeOnPath = findOnPathSync('claude', { env });
  const claudeMcpList =
    claudeOnPath && !deps.exec
      ? defaultExecAsync('claude', ['mcp', 'list']).then(
          (out) => ({ out }),
          (error: unknown) => ({ error }),
        )
      : undefined;
  // The companion handshakes (locus, ashlr-md) are the next slowest probe and
  // are already asynchronous, so they start now too: the synchronous launchctl
  // and phantom probes below used to run before they were even spawned.
  const companionsProbe = detectCompanions(deps.companionRunner ?? makeCompanionRunner(env));
  const checks: DoctorCheck[] = [];
  const push = (level: DoctorLevel, message: string): void => {
    checks.push({ level, message });
  };
  // Set as the checks run; `summarize` turns them into ready/summary/nextStep.
  /** Declared plugin/hook/MCP configuration, not proof of a live connection. */
  let wired = false;
  /** True when this repo has a .lexicon.yaml the user has not approved, so its terms are not being applied. */
  let untrustedProject = false;
  /** Terms in that unmerged project file, so an otherwise empty lexicon is not reported as "not set up yet". */
  let skippedProjectTerms = 0;
  /** Lexicon files that exist but do not parse. These make every other verdict wrong, so they are reported first. */
  const unreadable: UnreadableLexicon[] = [];

  // --- lexicon files -------------------------------------------------------
  const paths = resolvePaths({ cwd, env, home });
  const files: LexiconFile[] = [];

  try {
    const g = await readLexiconFile(paths.global, 'global');
    if (g.exists) {
      push('ok', `global lexicon parses: ${paths.global} (${plural(g.lexicon.terms.length, 'term')})`);
      files.push(g);
    } else {
      // `lexicon setup`, not `lexicon init`: init creates an empty file and
      // stops, so a first-time user who followed it was then told the
      // lexicon has no terms. Setup creates the file, seeds it and wires a
      // client, and it is the verdict's next step for this state too.
      push('fail', `global lexicon missing: ${paths.global} (run: lexicon setup)`);
    }
  } catch (err) {
    const error = errorMessage(err);
    const kind = unreadableKind(error);
    unreadable.push({ path: paths.global, scope: 'global', error, kind });
    // The fix comes before the detail: a rendered check is capped at 200
    // characters, and the parse error plus an absolute path will reach that.
    push(
      'fail',
      kind === 'read'
        ? `global lexicon cannot be read (${readFix('global')}): ${error}`
        : `global lexicon does not parse (run: ${editCommand('global')}): ${error}`,
    );
  }

  // The trust registry beside the global lexicon, read with the same env and
  // home as the lexicon paths. One that cannot be used was read as empty and
  // never mentioned: a trusted project file was reported as untrusted, with
  // `lexicon trust` as the fix, which then refused the broken registry.
  const trustOpts = { cwd, env, home };
  const trustPath = getTrustPath(trustOpts);
  const trustProblem = await trustRegistryProblem(trustOpts);
  if (trustProblem !== undefined) {
    push(
      'fail',
      `trust registry ${trustProblem}, so every project lexicon reads as untrusted and trusting one fails ` +
        `(fix the JSON in it, or move it aside and trust each project again): ${trustPath}`,
    );
  }

  // The state files beside the global lexicon. Each is read as empty or
  // missing when it is broken, so without these a broken one was never
  // mentioned; warnings, since lexicon still corrects without any of them.
  for (const message of await stateFileWarnings(paths.global, trustOpts)) push('warn', message);

  if (paths.project) {
    try {
      const p = await readLexiconFile(paths.project, 'project');
      push('ok', `project lexicon parses: ${paths.project} (${plural(p.lexicon.terms.length, 'term')})`);
      const trust = await isTrusted(p, trustOpts);
      if (trust === 'trusted') {
        push('ok', 'project lexicon is trusted and merged');
        files.push(p);
      } else if (trust === 'changed') {
        untrustedProject = true;
        skippedProjectTerms = p.lexicon.terms.length;
        push('warn', `project lexicon content changed since trusted; not merged (run lexicon trust again)`);
      } else {
        untrustedProject = true;
        skippedProjectTerms = p.lexicon.terms.length;
        push('warn', `project lexicon is untrusted and not merged: ${paths.project} (review it, then run: lexicon trust)`);
      }
    } catch (err) {
      const error = errorMessage(err);
      const kind = unreadableKind(error);
      unreadable.push({ path: paths.project, scope: 'project', error, kind });
      push(
        'fail',
        kind === 'read'
          ? `project lexicon cannot be read (${readFix('project')}): ${error}`
          : `project lexicon does not parse (run: ${editCommand('project')}): ${error}`,
      );
    }
  } else {
    push('info', 'no project lexicon (.lexicon.yaml) found from ' + cwd);
  }

  // --- term-level checks -----------------------------------------------------
  const canonicalOwners = new Map<string, { term: Term; scope: TermScope }[]>();
  const allTerms: { term: Term; scope: TermScope }[] = [];
  for (const f of files) {
    for (const term of f.lexicon.terms) {
      const entry = { term, scope: f.scope };
      allTerms.push(entry);
      // Folded as the store compares canonicals (NFC too): `Café` written two ways is one term defined twice.
      const key = spellingKey(term.canonical);
      const list = canonicalOwners.get(key) ?? [];
      list.push(entry);
      canonicalOwners.set(key, list);
    }
  }
  push('info', `${plural(canonicalOwners.size, 'unique term')} across ${plural(files.length, 'file')}`);

  for (const [, owners] of canonicalOwners) {
    const scopes = new Set(owners.map((o) => o.scope));
    if (scopes.size > 1) {
      push('warn', `"${owners[0].term.canonical}" is defined in both global and project lexicons (project wins, aliases merge)`);
    } else if (owners.length > 1) {
      push('fail', `"${owners[0].term.canonical}" is defined ${owners.length} times in the ${owners[0].scope} lexicon`);
    }
  }

  const aliasOwners = new Map<string, { alias: string; terms: Term[] }>();
  // Counted where each conflict is found: the ok line below was suppressed by
  // any failing check whose text held "conflict", such as a term of that name
  // defined twice or a parse error quoting the word.
  let aliasCanonicalConflicts = 0;
  const fold = (w: string): string => collapseWhitespace(w).toLowerCase();
  for (const { term } of allTerms) {
    // The matcher compares never-words case-insensitively, so an alias that is
    // also one of them is dead weight that looks like it works.
    const never = new Set((term.never ?? []).map(fold));
    for (const alias of term.aliases) {
      const key = spellingKey(alias);
      if (!key) continue;
      if (never.has(fold(alias))) {
        push('warn', `alias "${alias}" of "${term.canonical}" is also in its never list, so it never fires (remove one of them)`);
      }
      const other = canonicalOwners.get(key);
      if (other && !other.some((o) => o.term === term) && key !== spellingKey(term.canonical)) {
        aliasCanonicalConflicts++;
        push('fail', `alias "${alias}" of "${term.canonical}" equals the canonical of "${other[0].term.canonical}" (conflict)`);
      }
      if (COMMON_WORDS.has(key)) {
        push('warn', `alias "${alias}" of "${term.canonical}" is a common English word and will fire on ordinary text`);
      }
      const owned = aliasOwners.get(key) ?? { alias, terms: [] };
      owned.terms.push(term);
      aliasOwners.set(key, owned);
    }
  }
  for (const { alias, terms } of aliasOwners.values()) {
    // Each term once (a global and a project copy are one), named as the
    // user spelled it: the folded keys printed `ashlr.ai` for Ashlr.AI.
    const distinct = new Map<string, string>();
    for (const t of terms) if (!distinct.has(spellingKey(t.canonical))) distinct.set(spellingKey(t.canonical), t.canonical);
    if (distinct.size > 1) {
      push('warn', `alias "${alias}" belongs to several terms: ${[...distinct.values()].join(', ')} (ambiguous)`);
    }
  }
  if (allTerms.length > 0 && aliasCanonicalConflicts === 0) {
    push('ok', 'no alias/canonical conflicts');
  }

  // --- Claude Code plugin / hooks -------------------------------------------------
  // `lexicon install claude --scope project` writes its hooks into the repo's
  // shared .claude/settings.json, not the user's file, and Claude Code also
  // reads the uncommitted settings.local.json beside it. Both are read in the
  // working directory and, run from a subdirectory, at the git root (where
  // Claude Code is usually started); each hit names the file and its scope.
  const settingsPath = deps.settingsPath ?? path.join(claudeConfigDir(env, home), 'settings.json');
  const projectSettingsPath = deps.projectSettingsPath ?? path.join(cwd, '.claude', 'settings.json');
  const projectSettingsFiles = deps.projectSettingsPath !== undefined ? [projectSettingsPath] : projectSettingsCandidates(cwd);
  const projectFiles = projectSettingsFiles
    .filter((file) => path.resolve(file) !== path.resolve(settingsPath))
    .map((file) => ({ file, scope: file.endsWith('settings.local.json') ? ('local' as const) : ('project' as const) }));
  const installedPluginsPath =
    deps.installedPluginsPath ?? path.join(claudeConfigDir(env, home), 'plugins', 'installed_plugins.json');
  const settings = await readDoctorConfigJson(settingsPath);
  const projectReads = await Promise.all(projectFiles.map(async (f) => ({ ...f, read: await readDoctorConfigJson(f.file) })));
  const installed = await readDoctorConfigJson(installedPluginsPath);
  if (settings.error) push('warn', `Claude settings configuration is unconfirmed (${settings.error}): ${settingsPath}${UNCONFIRMED_FIX}`);
  for (const p of projectReads) {
    if (p.read.error) push('warn', `Claude ${p.scope} settings configuration is unconfirmed (${p.read.error}): ${p.file}${UNCONFIRMED_FIX}`);
  }
  if (installed.error) push('warn', `Claude installed-plugin configuration is unconfirmed (${installed.error}): ${installedPluginsPath}${UNCONFIRMED_FIX}`);
  let pluginId = findInstalledLexiconPlugin(settings.value, installed.value);
  for (const p of projectReads) pluginId ??= findInstalledLexiconPlugin(p.read.value, undefined);
  if (pluginId) {
    wired = true;
    push('ok', `lexicon plugin installed as ${pluginId} (its hooks and MCP server are used)`);
  } else {
    for (const event of HOOK_EVENTS) {
      let found = false;
      if (settingsHasLexiconHook(settings.value, event)) {
        found = true;
        push('ok', `${event} hook found in ${settingsPath} (user scope)`);
      }
      for (const p of projectReads) {
        if (!settingsHasLexiconHook(p.read.value, event)) continue;
        found = true;
        push('ok', `${event} hook found in ${p.file} (${p.scope} scope)`);
      }
      if (found) {
        wired = true;
      } else {
        const looked = [`${settingsPath} (user scope)`, ...projectFiles.map((p) => `${p.file} (${p.scope} scope)`)];
        const where = looked.length === 1 ? looked[0] : `${looked.slice(0, -1).join(', ')} or ${looked.at(-1)}`;
        push(
          'warn',
          `${event} hook not found in ${where} (fine if you use the plugin; otherwise run: lexicon install claude --apply)`,
        );
      }
    }
  }

  // --- other MCP clients ----------------------------------------------------------
  // `lexicon setup --clients cursor` and `lexicon install <client>` write these
  // files; without this a Cursor- or Codex-only user would be told to register
  // Claude. User-level files only, the ones `install` writes by default.
  const otherClients: string[] = [];
  for (const client of FILE_CLIENTS) {
    let file: string;
    try {
      file = configPathFor(client, { home, cwd, platform, env, project: false });
    } catch {
      continue;
    }
    const read = await readDoctorConfigText(file);
    if (read.status === 'missing') continue;
    if (read.status === 'unconfirmed') {
      push('warn', `${client} client configuration is unconfirmed (${read.reason})`);
      continue;
    }
    const text = read.text;
    if (client !== 'codex' && !parsesAsJson(text)) {
      push('warn', `could not parse ${client} client configuration as JSON, so a lexicon entry there was not checked`);
      continue;
    }
    if (registersLexicon(client, text)) {
      otherClients.push(client);
      wired = true;
      push('ok', `lexicon MCP server configuration found for ${client}: ${file}`);
    }
  }

  // --- claude CLI ---------------------------------------------------------------
  const claudeBin = claudeOnPath;
  if (!claudeBin) {
    push('warn', 'claude CLI not found on PATH (MCP + hook integration unavailable)');
  } else {
    push('ok', `claude CLI found: ${claudeBin}`);
    try {
      const listed = claudeMcpList ? await claudeMcpList : undefined;
      if (listed && 'error' in listed) throw listed.error;
      const out = listed ? listed.out : exec('claude', ['mcp', 'list']);
      if (claudeListsLexiconServer(out)) {
        wired = true;
        push('ok', 'lexicon MCP server is registered with claude');
      } else if (pluginId) push('warn', `lexicon MCP server not listed by "claude mcp list"; the ${pluginId} plugin provides it when enabled`);
      else if (otherClients.length > 0) push('warn', `lexicon MCP server not registered with claude (using ${otherClients.join(', ')}; to add claude too, run: lexicon install claude --apply)`);
      else push('fail', 'lexicon MCP server not registered with claude (run: lexicon install claude --apply)');
    } catch (err) {
      push('warn', `could not run "claude mcp list": ${errorMessage(err)}`);
    }
  }

  // --- login service (lexicon serve --install) ------------------------------------
  checks.push(await checkLoginService({ platform, env, exec, home, ...(deps.uid !== undefined ? { uid: deps.uid } : {}) }));

  // --- phantom (report-only, value-free) -----------------------------------------
  checks.push(checkPhantomPresence({ env, exec }));

  // --- clipboard -----------------------------------------------------------------
  try {
    const backend = await detectClipboardBackend(platform, env, async (bin) => findOnPathSync(bin, { env }) !== undefined);
    push('ok', `clipboard backend: ${backend.name}${backend.description ? ` (${backend.description})` : ''}`);
  } catch (err) {
    push('warn', `no clipboard backend found (${errorMessage(err)})`);
  }

  // --- voice (lexicon voice: ffmpeg -> whisper.cpp) ------------------------------
  // Warnings only: dictation is optional and the rest of the tool works without it.
  const whisperOverride = env.LEXICON_WHISPER_BIN;
  const whisperCli = whisperOverride ? (existsSync(whisperOverride) ? whisperOverride : undefined) : locateToolSync(WHISPER_BIN_NAMES, env, platform);
  if (whisperCli) push('ok', `whisper-cli found: ${whisperCli}`);
  else push('warn', `whisper-cli not found (needed by lexicon voice; ${installHint(platform, { ffmpeg: false, whisper: true })})`);
  const ffmpegOverride = env.LEXICON_FFMPEG_BIN;
  const ffmpegBin = ffmpegOverride ? (existsSync(ffmpegOverride) ? ffmpegOverride : undefined) : locateToolSync(['ffmpeg'], env, platform);
  if (ffmpegBin) push('ok', `ffmpeg found: ${ffmpegBin}`);
  else push('warn', `ffmpeg not found (needed by lexicon voice; ${installHint(platform, { ffmpeg: true, whisper: false })})`);
  let model: ReturnType<typeof resolveModel> | undefined;
  try {
    model = resolveModel(DEFAULT_MODEL, { globalPath: paths.global, env });
  } catch (e) {
    // LEXICON_WHISPER_MODELS that is not absolute
    push('warn', `${errorMessage(e)} (lexicon voice refuses to run with it)`);
  }
  if (model) {
    push(
      model.problem !== undefined ? 'warn' : 'info',
      model.present
        ? `whisper model ${DEFAULT_MODEL} present: ${model.path}`
        : model.problem !== undefined
          ? `whisper model ${DEFAULT_MODEL} at ${model.path} is not usable: ${model.problem}${model.modified ? '' : ' (lexicon voice downloads it again on its next run)'}`
          : `whisper model ${DEFAULT_MODEL} absent (lexicon voice downloads it to ${model.path} on first run)`,
    );
  }
  if (platform === 'darwin') {
    push('info', 'lexicon voice records the microphone: the terminal or launcher running it needs Microphone permission (System Settings > Privacy & Security > Microphone)');
  }

  // --- companions (locus, ashlr-md): info only, never warn or fail -------
  const companions = await companionsProbe;
  for (const c of companions) push('info', companionCheckMessage(c));

  // For an agent every check's hint names the tool or the npx form, as
  // `nextStep` does; `lexicon doctor` prints the checks unchanged.
  if (opts.audience === 'mcp') for (const check of checks) check.message = mcpRunHints(check.message);
  const verdict = summarize(
    checks,
    {
      terms: canonicalOwners.size,
      wired,
      untrustedProject,
      skippedProjectTerms,
      unreadable,
      ...(trustProblem !== undefined ? { brokenTrust: { path: trustPath, problem: trustProblem } } : {}),
    },
    opts.audience,
  );
  const firstFail = checks.find((c) => c.level === 'fail');
  return {
    ok: firstFail === undefined,
    ready: verdict.ready,
    summary: verdict.summary,
    nextStep: verdict.nextStep,
    ...(firstFail ? { error: firstFail.message } : {}),
    checks,
    paths: {
      global: paths.global,
      ...(paths.project ? { project: paths.project } : {}),
      trust: trustPath,
      settings: settingsPath,
      projectSettings: projectSettingsPath,
      projectSettingsFiles,
      installedPlugins: installedPluginsPath,
    },
    versions: { lexicon: packageVersion(import.meta.url), node: process.version, platform },
    companions,
  };
}
