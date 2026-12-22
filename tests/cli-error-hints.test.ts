import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { debugRequested, fail, systemErrorHint, systemErrorMessage } from '../src/cli/io.js';
import type { IO } from '../src/cli/args.js';
import { MAX_IMPORT_BYTES } from '../src/cli/import-limit.js';
import { bundleChildEntry } from './helpers.js';

function capture(): { io: IO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) } as IO, out, err };
}
function sysErr(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

const CODES = [
  'EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST',
  'EBUSY', 'EMFILE', 'ELOOP', 'ENAMETOOLONG', 'EADDRINUSE', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT',
];

describe('system error hints', () => {
  it.each(CODES)('%s names why and a command to run', (code) => {
    const hint = systemErrorHint(sysErr(code, `${code}: boom`));
    expect(hint).toBeTruthy();
    expect(hint).toMatch(/:/);
  });

  it('has no hint for an unknown code or a plain error', () => {
    expect(systemErrorHint(sysErr('EWEIRD', 'x'))).toBeUndefined();
    expect(systemErrorHint(sysErr('constructor', 'x'))).toBeUndefined();
    expect(systemErrorHint(new Error('x'))).toBeUndefined();
    expect(systemErrorHint(null)).toBeUndefined();
  });

  it('keeps replacement syntax and placeholder text literal in a recovery path', () => {
    const file = '/tmp/$&/<dir>/word list';
    const error = Object.assign(sysErr('EEXIST', 'already exists'), { path: file });
    expect(systemErrorHint(error)).toContain(`(rm '${file}')`);
    expect(systemErrorHint({ code: 'EEXIST', path: '-draft' })).toContain('(rm ./-draft)');
    expect(systemErrorHint({ code: 'EEXIST', path: 'word\nlist' })).toContain('(rm <file>)');
  });

  it('puts the failing path and port in the command it names', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon a b '));
    const existing = path.join(dir, 'x.md');
    await fs.writeFile(existing, '');
    const open = Object.assign(sysErr('EACCES', `EACCES: permission denied, open '${existing}'`), { path: existing, syscall: 'open' });
    expect(systemErrorHint(open)).toContain(`chmod u+rw '${existing}'`);
    await fs.rm(dir, { recursive: true, force: true });
    const gone = Object.assign(sysErr('ENOENT', "ENOENT: no such file or directory, open '/tmp/nope/x.md'"), { path: '/tmp/nope/x.md', syscall: 'open' });
    expect(systemErrorHint(gone)).toContain('mkdir -p /tmp/nope');
    const taken = Object.assign(sysErr('EADDRINUSE', 'EADDRINUSE: address already in use'), { port: 41733, syscall: 'listen' });
    expect(systemErrorHint(taken)).toContain('lsof -i :41733');
    // Without a path the placeholder stays, as before.
    expect(systemErrorHint(sysErr('EACCES', 'EACCES: boom'))).toContain('chmod u+rw <file>');
  });

  // Catches: `spawn xclip ENOENT` was told to `mkdir -p xclip` (the file-ENOENT
  // step) when the missing thing was the program, not a lexicon file.
  it('names the missing program for a spawn ENOENT, not a folder to make', () => {
    const spawn = Object.assign(sysErr('ENOENT', 'spawn xclip ENOENT'), { syscall: 'spawn xclip', path: 'xclip' });
    expect(systemErrorMessage(spawn)).toBe('could not start xclip: it is not installed or is not on PATH (ENOENT)');
    const hint = systemErrorHint(spawn) ?? '';
    expect(hint).toContain('xclip is not installed or is not on PATH');
    expect(hint).not.toContain('mkdir');
    // spawnSync reads the same way; a program with no usable name keeps "the program".
    const sync = Object.assign(sysErr('ENOENT', 'spawnSync git ENOENT'), { syscall: 'spawnSync git', path: 'git' });
    expect(systemErrorHint(sync)).toContain('git is not installed');
    const unnamed = Object.assign(sysErr('ENOENT', 'spawn ENOENT'), { syscall: 'spawn ' });
    expect(systemErrorHint(unnamed)).toContain('the program is not installed');
  });

  it('says to chmod a program that exists but will not run; other spawn codes pass through', () => {
    const noexec = Object.assign(sysErr('EACCES', 'spawn /opt/xclip EACCES'), { syscall: 'spawn /opt/xclip', path: '/opt/xclip' });
    expect(systemErrorMessage(noexec)).toBe('could not start /opt/xclip: it exists but is not executable (EACCES)');
    expect(systemErrorHint(noexec)).toContain('chmod +x /opt/xclip');
    const other = Object.assign(sysErr('EIO', 'spawn xclip EIO'), { syscall: 'spawn xclip', path: 'xclip' });
    expect(systemErrorHint(other)).toBeUndefined();
    expect(systemErrorMessage(other)).toBeUndefined();
  });

  // Catches: a Unix-socket EADDRINUSE reported port -1, which printed
  // "lsof -i :-1" and "--port"; `daemon --expander` takes --socket.
  it('points a taken unix socket at --socket and names the socket, not a port', () => {
    const sock = Object.assign(sysErr('EADDRINUSE', "EADDRINUSE: address already in use, listen '/tmp/lexicon expander.sock'"), {
      syscall: 'listen',
      port: -1,
      address: '/tmp/lexicon expander.sock',
    });
    const hint = systemErrorHint(sock) ?? '';
    expect(hint).toContain('--socket');
    expect(hint).toContain("lsof '/tmp/lexicon expander.sock'");
    expect(hint).not.toContain('--port');
    // An unusable address leaves the advice and drops the name.
    const unsanitary = Object.assign(sysErr('EADDRINUSE', 'x'), { syscall: 'listen', port: -1, address: '/tmp/a\nb' });
    const bare = systemErrorHint(unsanitary) ?? '';
    expect(bare).toContain('--socket');
    expect(bare).not.toContain('/tmp/a');
    // A TCP bind keeps the port advice.
    const tcp = Object.assign(sysErr('EADDRINUSE', 'EADDRINUSE: address already in use'), { port: 41733, syscall: 'listen' });
    expect(systemErrorHint(tcp)).toContain('lsof -i :41733');
  });

  // Catches: a refused lock file beside the lexicon (unwritable folder) was
  // told to `chmod u+rw <lock file>`, a file that does not exist.
  it('points a refused create at the folder, not the missing file', () => {
    const lock = '/tmp/lexicon-missing-dir-for-test/lexicon.yaml.lock';
    for (const code of ['EACCES', 'EPERM']) {
      const hint = systemErrorHint(Object.assign(sysErr(code, `${code}: permission denied, open '${lock}'`), { path: lock, syscall: 'open' })) ?? '';
      expect(hint).toContain('chmod u+w /tmp/lexicon-missing-dir-for-test');
      expect(hint).not.toContain('.lock');
    }
  });

  it('turns a bare fs error message into what lexicon was doing', () => {
    const msg = (code: string, message: string): string | undefined => systemErrorMessage(sysErr(code, message));
    expect(msg('ENOENT', "ENOENT: no such file or directory, mkdir '/nonexistent'")).toBe('could not create folder /nonexistent: no such file or directory (ENOENT)');
    expect(msg('EACCES', "EACCES: permission denied, open '/x/a.md'")).toBe('could not open /x/a.md: permission denied (EACCES)');
    expect(msg('EXDEV', "EXDEV: cross-device link not permitted, rename '/a' -> '/b'")).toBe('could not move /a to /b: cross-device link not permitted (EXDEV)');
    // Left alone: no path, a code that does not match, an unknown syscall, a lexicon message, no code.
    expect(msg('ENOSPC', 'ENOSPC: no space left on device, write')).toBeUndefined();
    expect(msg('EACCES', "ENOENT: no such file or directory, open '/x'")).toBeUndefined();
    expect(msg('ENOENT', "ENOENT: no such file or directory, frobnicate '/x'")).toBeUndefined();
    expect(msg('ENOENT', 'file not found: /x')).toBeUndefined();
    expect(systemErrorMessage(new Error("ENOENT: no such file or directory, open '/x'"))).toBeUndefined();
  });

  it('fail prints the rewritten message on stderr and in --json', () => {
    const { io, out, err } = capture();
    fail(io, Object.assign(sysErr('ENOENT', "ENOENT: no such file or directory, mkdir '/nonexistent'"), { path: '/nonexistent', syscall: 'mkdir' }), true);
    expect(JSON.parse(out.join(''))).toMatchObject({ ok: false, error: 'could not create folder /nonexistent: no such file or directory (ENOENT)' });
    expect(err[0]).toBe('lexicon: could not create folder /nonexistent: no such file or directory (ENOENT)\n');
  });

  it('does not suggest a mkdir that would fail the same way', () => {
    const mkdir = Object.assign(sysErr('ENOENT', "ENOENT: no such file or directory, mkdir '/nonexistent'"), { path: '/nonexistent', syscall: 'mkdir' });
    const hint = systemErrorHint(mkdir) ?? '';
    expect(hint).toContain('cannot be created there');
    expect(hint).not.toContain('mkdir -p');
  });

  it('fail prints message then hint, with no stack by default', () => {
    const { io, err } = capture();
    const code = fail(io, sysErr('ENOSPC', "ENOSPC: no space left on device, write"), false);
    expect(code).toBe(1);
    expect(err[0]).toContain('ENOSPC');
    expect(err[1]).toContain('disk is full');
    expect(err.join('')).not.toMatch(/\n\s+at /);
  });

  it('fail puts the hint in the --json nextStep', () => {
    const { io, out } = capture();
    fail(io, sysErr('EACCES', "EACCES: permission denied, open '/x'"), true);
    expect(JSON.parse(out.join(''))).toMatchObject({ ok: false, nextStep: expect.stringContaining('chmod') });
  });

  it('debugRequested reads --debug or LEXICON_DEBUG=1', () => {
    expect(debugRequested(['node', 'x', 'list'], {})).toBe(false);
    expect(debugRequested(['node', 'x', 'list', '--debug'], {})).toBe(true);
    expect(debugRequested(['node', 'x', 'import', '--', '--debug'], {})).toBe(false);
    expect(debugRequested(['node', 'x'], { LEXICON_DEBUG: '1' })).toBe(true);
  });

  it('fail prints the stack under LEXICON_DEBUG=1', () => {
    const prev = process.env.LEXICON_DEBUG;
    process.env.LEXICON_DEBUG = '1';
    try {
      const { io, err } = capture();
      fail(io, new Error('kaboom'), false);
      expect(err.join('')).toMatch(/\bat /);
    } finally {
      if (prev === undefined) delete process.env.LEXICON_DEBUG;
      else process.env.LEXICON_DEBUG = prev;
    }
  });
});

describe('CLI recovery commands', () => {
  let dir: string;
  let cli: string;

  beforeAll(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon error hints ')));
    await fs.mkdir(path.join(dir, '.git'));
    await fs.writeFile(path.join(dir, 'terms.csv'), 'canonical,alias\n');
    await fs.writeFile(path.join(dir, 'oversized.csv'), '');
    await fs.truncate(path.join(dir, 'oversized.csv'), MAX_IMPORT_BYTES + 1);
    await fs.writeFile(path.join(dir, 'pending-aliases.yaml'), 'pending: [\n');
    cli = await bundleChildEntry("import './src/cli/index.js';", path.join(dir, 'lexicon.mjs'));
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function run(args: string[]) {
    return spawnSync(process.execPath, [cli, '--cwd', dir, ...args], {
      cwd: dir,
      env: {
        ...process.env,
        HOME: dir,
        USERPROFILE: dir,
        LEXICON_PATH: path.join(dir, 'lexicon.yaml'),
        LEXICON_DEBUG: '',
        XDG_CONFIG_HOME: dir,
        XDG_STATE_HOME: dir,
        XDG_RUNTIME_DIR: dir,
      },
      encoding: 'utf8',
      timeout: 20_000,
    });
  }

  it.each([
    { args: ['list', '--cwd', 'missing directory'], reason: 'is not an accessible directory', command: 'lexicon --cwd . path' },
    { args: ['list', '--category', 'typo'], reason: 'unknown category "typo"', command: 'lexicon list --category brand' },
    // Catches: add, export and import all suggested `lexicon list --category brand`.
    { args: ['add', 'Foo', 'bar', '--category', 'typo'], reason: 'unknown category "typo"', command: 'lexicon add <canonical> <alias> --category brand' },
    { args: ['export', 'wispr', '--category', 'typo'], reason: 'unknown category "typo"', command: 'lexicon export wispr --category brand' },
    { args: ['import', 'terms.csv', '--category', 'typo'], reason: 'unknown category "typo"', command: 'lexicon import <file> --category brand' },
    { args: ['harvest', 'missing directory'], reason: 'path does not exist', command: 'lexicon harvest' },
    { args: ['harvest', 'terms.csv'], reason: 'not a directory', command: 'lexicon harvest' },
    { args: ['import'], reason: 'import needs an input file', command: 'lexicon import ./terms.csv --dry-run' },
    { args: ['import', '--guided', 'terms.csv'], reason: 'because it gathers vocabulary from your sources', command: 'lexicon import --guided' },
    { args: ['import', 'oversized.csv'], reason: '8 MB) import limit', command: 'lexicon import ./terms-part-1.csv --dry-run' },
    { args: ['pending', 'accept'], reason: 'no ids were given', command: 'lexicon pending list' },
    { args: ['pending', 'list'], reason: 'is not valid YAML', command: 'lexicon pending list' },
    { args: ['daemon', '--socket', './my socket'], reason: 'clipboard modes open no socket', command: "lexicon daemon --expander --socket './my socket'" },
    { args: ['daemon', '--expander', '--paste'], reason: 'starts a resident socket server', command: 'lexicon daemon --once --paste' },
    { args: ['daemon', '--paste'], reason: 'clipboard watching does not automatically paste changes', command: 'lexicon daemon --once --paste' },
    { args: ['daemon', '--once', '--paste', '--dry-run'], reason: 'previewing leaves the clipboard unchanged', command: 'lexicon daemon --once --dry-run' },
  ])('$args reports the reason and recovery command on stderr and in JSON', ({ args, reason, command }) => {
    const result = run([...args, '--json']);
    expect(result.status).toBe(1);
    const doc = JSON.parse(result.stdout);
    expect(doc).toEqual({ ok: false, error: expect.stringContaining(reason), nextStep: expect.stringContaining(command) });
    expect(result.stderr).toBe(`lexicon: ${doc.error}\nlexicon: ${doc.nextStep}\n`);
  });

  // A regular file cannot become an output directory, even for a privileged user.
  it('says which folder --out could not create, without the raw errno text', async () => {
    const blocked = path.join(dir, 'terms.csv');
    const result = run(['export', 'wispr', '--out', path.join(blocked, 'x.csv'), '--json']);
    expect(result.status).toBe(1);
    const doc = JSON.parse(result.stdout);
    expect(doc).toEqual({
      ok: false,
      error: `could not create folder ${blocked}: file already exists (EEXIST)`,
      nextStep: expect.any(String),
    });
    expect(doc.nextStep.length).toBeGreaterThan(0);
    expect(result.stderr).toContain(`lexicon: ${doc.error}\nlexicon: ${doc.nextStep}\n`);
    expect(result.stderr).not.toContain('EEXIST: file already exists, mkdir');
    expect(await fs.readFile(blocked, 'utf8')).toBe('canonical,alias\n');
  });

  it('opens no editor when the project lexicon is missing and gives the init command', () => {
    const result = run(['edit', '--project']);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe(
      `lexicon: no project lexicon found for ${dir}, so there is no file to open\n` +
      `lexicon: create it with lexicon --cwd '${dir}' init --project, then rerun edit\n`,
    );
  });

  it.each([
    { args: ['pack', 'install'], hint: 'Did you mean lexicon pack add? e.g. lexicon pack add developer; it takes a subcommand (list, add, remove, show, search, update, validate), not "install"; see: lexicon pack --help' },
    { args: ['pack', 'info', 'x'], hint: 'Did you mean lexicon pack show? e.g. lexicon pack show developer; it takes a subcommand (list, add, remove, show, search, update, validate), not "info"; see: lexicon pack --help' },
    { args: ['pack', 'bogus'], hint: 'it takes a subcommand (list, add, remove, show, search, update, validate), not "bogus"; see: lexicon pack --help' },
    { args: ['pending', 'approve', 'x'], hint: 'it takes a subcommand (list, accept, reject), not "approve"; see: lexicon pending --help' },
    { args: ['pending', 'ls'], hint: 'Did you mean lexicon pending list?; it takes a subcommand (list, accept, reject), not "ls"; see: lexicon pending --help' },
    { args: ['terms', 'ls'], hint: 'Did you mean lexicon terms? Running lexicon terms with no subcommand lists the terms; it takes a subcommand (add), not "ls"; see: lexicon terms --help' },
    { args: ['terms', 'rm', 'Foo'], hint: 'to remove a term, run: lexicon remove "Ashlr.AI"; it takes a subcommand (add), not "rm"; see: lexicon terms --help' },
    { args: ['remove', 'Ashlr', 'AI'], hint: 'it takes [options] <canonical> (quote a value with spaces); see: lexicon remove --help' },
    { args: ['export', 'wispr', 'extra'], hint: 'it takes [options] [format] (quote a value with spaces); see: lexicon export --help' },
    { args: ['suggest', 'foo'], hint: 'it takes no arguments, only options; see: lexicon suggest --help' },
    { args: ['voice', 'status'], hint: 'Did you mean lexicon voice --status?; it takes no arguments, only options; see: lexicon voice --help' },
    { args: ['voice', 'stop'], hint: 'Did you mean lexicon voice --toggle? Run it once to start recording and again to stop and transcribe; it takes no arguments, only options; see: lexicon voice --help' },
    { args: ['serve', 'token'], hint: 'Did you mean lexicon serve --show? It prints the URL and bearer token; it takes no arguments, only options; see: lexicon serve --help' },
    { args: ['doctor', 'fix'], hint: 'Did you mean lexicon doctor --fix? It previews the safe repairs; add --apply to make them; it takes no arguments, only options; see: lexicon doctor --help' },
  ])('$args: too many arguments says what the command takes', ({ args, hint }) => {
    const result = run(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`(${hint})`);
    expect(result.stderr).not.toContain('(use --help for usage)');
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });

  it.each([
    { args: ['remove', '--canonical', 'Foo'], expected: '--canonical is an argument, not an option: lexicon remove <canonical> (e.g. lexicon remove "Ashlr.AI")' },
    { args: ['install', '--client', 'cursor'], expected: '--client is an argument, not an option: lexicon install <client> (e.g. lexicon install cursor)' },
    { args: ['import', '--file', 'terms.csv'], expected: '--file is an argument, not an option: lexicon import <file> (e.g. lexicon import ./terms.csv)' },
    { args: ['add', '--canonical', 'Foo'], expected: '--canonical is an argument, not an option: lexicon add <canonical> (e.g. lexicon add "Ashlr.AI")' },
    // remove has --alias, add does not: the singular names the variadic argument.
    { args: ['add', 'Foo', '--alias', 'foo'], expected: '--alias is an argument, not an option: lexicon add <canonical> <aliases...> (e.g. lexicon add "Ashlr.AI" Ashler Ashlar)' },
    { args: ['pending', 'accept', '--id', '3'], expected: '--id is an argument, not an option: lexicon pending accept <ids...>;' },
  ])('$args: positional argument passed as a flag shows a matching example, never wispr', ({ args, expected }) => {
    const result = run(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(expected);
    expect(result.stderr).not.toContain('wispr');
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });

  // Catches: install previews unless --apply and uninstall writes unless
  // --dry-run, so each one's flag on the other got only a flag list, and
  // `serve --stop` was told "Did you mean --show?" (which prints the token).
  it.each([
    { args: ['install', 'claude', '--dry-run'], expected: '(lexicon install already previews and writes nothing without --apply: drop --dry-run; ' },
    { args: ['uninstall', 'claude', '--apply'], expected: '(lexicon uninstall writes by default: drop --apply, or pass --dry-run to preview first; ' },
    { args: ['serve', '--stop'], expected: '(lexicon serve runs in the foreground: stop it with Ctrl-C in its terminal, or remove the login service with lexicon serve --uninstall; ' },
    { args: ['daemon', '--stop'], expected: '(lexicon daemon runs in the foreground: stop it with Ctrl-C in its terminal; ' },
  ])('$args: a flag from the other mode says which way the command defaults', ({ args, expected }) => {
    const result = run(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(expected);
    expect(result.stderr).not.toContain('Did you mean --show');
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });

  // Catches: `install claude-code` (the product name) named every client but
  // not the one meant.
  it.each([
    { args: ['install', 'claude-code'], hint: 'lexicon: did you mean claude? run: lexicon install claude\n' },
    { args: ['install', 'vs-code', '--apply'], hint: 'lexicon: did you mean vscode? run: lexicon install vscode --apply\n' },
    { args: ['uninstall', 'Claude Desktop'], hint: 'lexicon: did you mean claude-desktop? run: lexicon uninstall claude-desktop --dry-run to see what would be removed\n' },
  ])('$args: a near-miss client name gets the exact command', ({ args, hint }) => {
    const result = run(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('unknown client');
    expect(result.stderr).toContain(hint);
  });

  it.each([
    { args: ['serve', '--port', 'abc'], example: 'e.g. --port 41733', help: '(use lexicon serve --help for usage)' },
    { args: ['voice', '--seconds', 'abc'], example: 'e.g. --seconds 5', help: '(use lexicon voice --help for usage)' },
    { args: ['list', '--limit', 'abc'], example: 'e.g. --limit 50', help: '(use lexicon list --help for usage)' },
    { args: ['daemon', '--backend', 'bogus'], example: 'expected one of:', help: '(use lexicon daemon --help for usage)' },
  ])('$args: invalid option value points at that subcommand help', ({ args, example, help }) => {
    const result = run(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(example);
    expect(result.stderr).toContain(help);
    expect(result.stderr).not.toContain('(use --help for usage)');
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });

  it.each([
    { args: ['export', '--format', 'x'], hint: 'lexicon export takes [options] [format]; options: --out' },
    { args: ['stats', '--since', '7d'], hint: 'lexicon stats takes [options]; options: ' },
    { args: ['serve', '--token'], hint: 'lexicon serve takes [options]; options: ' },
  ])('$args: an unknown option names what the command takes', ({ args, hint }) => {
    const result = run(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(hint);
    expect(result.stderr).toContain(`see: lexicon ${args[0]} --help)`);
    expect(result.stderr).not.toContain('(use --help for usage)');
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });

  it.each([
    ['alias', 'lexicon add <canonical> <alias>'],
    ['match', 'lexicon normalize'],
    ['rm', 'lexicon remove'],
  ])('lexicon %s points at the command that does the job', (name, hint) => {
    const result = run([name]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(hint);
  });

  it('names an argument passed as a flag, and a flag left without its value', () => {
    const asFlag = run(['export', '--format', 'wispr']);
    expect(asFlag.status).toBe(1);
    expect(asFlag.stderr).toContain('--format is an argument, not an option: lexicon export <format> (e.g. lexicon export wispr)');
    const noValue = run(['export', '--out']);
    expect(noValue.status).toBe(1);
    expect(noValue.stderr).toContain('(put the value right after the flag, e.g. --out <file>; see: lexicon export --help)');
    expect(noValue.stderr).not.toContain('(use --help for usage)');
  });

  it.each([
    ['get', 'lexicon list --query'],
    ['test', 'lexicon normalize'],
    ['new', 'lexicon add'],
  ])('lexicon %s points at the command that does the job', (name, hint) => {
    const result = run([name]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(hint);
  });

  it.each([
    [['pack', 'search'], 'lexicon pack search cardiology'],
    [['pack', 'validate'], 'lexicon pack validate ./my-pack.yaml'],
  ])('%s without its argument shows an example', (args, example) => {
    const result = run(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(example);
  });

  it('test-select outside a git repository says why and how to continue', () => {
    // dir holds a bare `.git` directory, which git does not accept as a repository.
    const result = run(['test-select']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('lexicon: not inside a git repository');
    expect(result.stderr).toContain('lexicon test-select <file...>');
    expect(result.stderr).not.toContain('Command failed');
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });

  it('test-select in an initialized git repository with no commits says how to continue', async () => {
    const freshRepo = await fs.mkdtemp(path.join(dir, 'empty-repo-'));
    const init = spawnSync('git', ['init'], { cwd: freshRepo, encoding: 'utf8' });
    expect(init.status).toBe(0);
    const result = spawnSync(process.execPath, [cli, '--cwd', freshRepo, 'test-select', '--json'], {
      cwd: freshRepo,
      env: { ...process.env, HOME: dir, USERPROFILE: dir, LEXICON_PATH: path.join(dir, 'lexicon.yaml'), LEXICON_DEBUG: '' },
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(result.status).toBe(1);
    const doc = JSON.parse(result.stdout) as { ok: boolean; error: string; nextStep: string };
    expect(doc.ok).toBe(false);
    expect(doc.error).toContain('no commits yet');
    expect(doc.nextStep).toContain('git commit --allow-empty -m init');
    expect(doc.nextStep).toContain('lexicon test-select <file...>');
    expect(result.stderr).not.toContain('Command failed');
    expect(result.stderr).not.toContain('bad revision');
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });

  it('prints a thrown refusal stack only when --debug is a flag', () => {
    const args = ['import', '--category', 'typo', '--json=v1'];
    const plain = run([...args, '--', '--debug']);
    const debug = run([...args, '--debug', 'terms.csv']);
    expect(plain.status).toBe(1);
    expect(debug.status).toBe(1);
    expect(JSON.parse(debug.stdout)).toEqual(JSON.parse(plain.stdout));
    expect(JSON.parse(plain.stdout)).toMatchObject({
      ok: false,
      schemaVersion: 1,
      data: { ok: false, nextStep: expect.stringContaining('lexicon import <file> --category brand') },
    });
    expect(plain.stderr).not.toMatch(/\n\s+at /);
    expect(debug.stderr.startsWith(plain.stderr)).toBe(true);
    expect(debug.stderr).toMatch(/\n\s+at /);
  });
});
