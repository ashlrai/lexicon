/**
 * The wiring contract of buildProgram: which handler each command reaches and
 * with which options, that a handler's nonzero code becomes the process exit
 * code, and that the option parsers refuse bad values before any handler runs.
 * The handlers themselves are mocked one level down (the dynamic imports the
 * actions make); their own contracts live in each cmd-* suite.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SUGGEST_MAX_LIMIT } from '../src/core/caps.js';
import { buildProgram } from '../src/cli/program.js';
import { makeIO } from './helpers.js';

const h = vi.hoisted(() => ({
  runInit: vi.fn(async () => 0),
  runAdd: vi.fn(async () => 0),
  runRemove: vi.fn(async () => 0),
  runList: vi.fn(async () => 0),
  runNormalize: vi.fn(async () => 0),
  runHarvest: vi.fn(async () => 0),
  runExport: vi.fn(async () => 0),
  runPath: vi.fn(async () => 0),
  runDoctor: vi.fn(async () => 0),
  runTermsAdd: vi.fn(async () => 0),
  runPendingList: vi.fn(async () => 0),
  runPendingAccept: vi.fn(async () => 0),
  runPendingReject: vi.fn(async () => 0),
  runLearn: vi.fn(async () => 0),
  runStats: vi.fn(async () => 0),
  runTrust: vi.fn(async () => 0),
  runUntrust: vi.fn(async () => 0),
  runServe: vi.fn(async () => 0),
  runSuggest: vi.fn(async () => 0),
  runReview: vi.fn(async () => 0),
  runEdit: vi.fn(async () => 0),
  runSetupCli: vi.fn(async () => undefined),
  runImportCli: vi.fn(async () => undefined),
  runInstall: vi.fn(async () => 0),
  runUninstall: vi.fn(async () => 0),
  runTestSelect: vi.fn(() => undefined),
  runDaemonCommand: vi.fn(async () => 0),
  runVoiceCli: vi.fn(async () => undefined),
  runDoctorFix: vi.fn(async () => 0),
  refuseApplyWithoutFix: vi.fn(() => 1),
  mcpMain: vi.fn(async () => undefined),
  hookMain: vi.fn(async () => undefined),
}));

vi.mock('../src/cli/commands.js', () => ({
  runInit: h.runInit,
  runAdd: h.runAdd,
  runRemove: h.runRemove,
  runList: h.runList,
  runNormalize: h.runNormalize,
  runHarvest: h.runHarvest,
  runExport: h.runExport,
  runPath: h.runPath,
}));
vi.mock('../src/cli/cmd-doctor.js', () => ({ runDoctor: h.runDoctor }));
vi.mock('../src/cli/cmd-terms.js', () => ({ runTermsAdd: h.runTermsAdd }));
vi.mock('../src/cli/cmd-pending.js', () => ({
  runPendingList: h.runPendingList,
  runPendingAccept: h.runPendingAccept,
  runPendingReject: h.runPendingReject,
}));
vi.mock('../src/cli/cmd-learn.js', () => ({ runLearn: h.runLearn }));
vi.mock('../src/cli/cmd-stats.js', () => ({ runStats: h.runStats }));
vi.mock('../src/cli/cmd-trust.js', () => ({ runTrust: h.runTrust, runUntrust: h.runUntrust }));
vi.mock('../src/cli/cmd-serve.js', () => ({ runServe: h.runServe }));
vi.mock('../src/cli/cmd-suggest.js', () => ({ runSuggest: h.runSuggest }));
vi.mock('../src/cli/cmd-review.js', () => ({ runReview: h.runReview, runEdit: h.runEdit }));
vi.mock('../src/cli/cmd-setup.js', () => ({ runSetupCli: h.runSetupCli }));
vi.mock('../src/cli/cmd-import.js', () => ({ runImportCli: h.runImportCli }));
vi.mock('../src/cli/cmd-install.js', () => ({ runInstall: h.runInstall }));
vi.mock('../src/cli/cmd-uninstall.js', () => ({ runUninstall: h.runUninstall }));
vi.mock('../src/cli/cmd-test-select.js', () => ({ runTestSelect: h.runTestSelect }));
vi.mock('../src/daemon/clipboard.js', () => ({ runDaemonCommand: h.runDaemonCommand }));
vi.mock('../src/cli/cmd-voice.js', () => ({ runVoiceCli: h.runVoiceCli }));
vi.mock('../src/cli/doctor-fix.js', () => ({
  runDoctorFix: h.runDoctorFix,
  refuseApplyWithoutFix: h.refuseApplyWithoutFix,
}));
vi.mock('../src/mcp/server.js', () => ({ main: h.mcpMain }));
vi.mock('../src/hooks/user-prompt-submit.js', () => ({ main: h.hookMain }));

function cli(): { run: (...args: string[]) => Promise<unknown>; io: ReturnType<typeof makeIO>; program: ReturnType<typeof buildProgram> } {
  const io = makeIO();
  const program = buildProgram(io);
  return { run: (...args: string[]) => program.parseAsync(['node', 'lexicon', ...args]), io, program };
}

beforeEach(() => {
  for (const fn of Object.values(h)) fn.mockClear();
  h.refuseApplyWithoutFix.mockReturnValue(1);
  process.exitCode = undefined;
});

describe('dispatch: each command reaches its handler with its options mapped', () => {
  it('init forwards --project --dry-run and the global --cwd', async () => {
    const { run } = cli();
    await run('--cwd', '/work', 'init', '--project', '--dry-run');
    expect(h.runInit).toHaveBeenCalledWith({ project: true, dryRun: true, cwd: '/work' }, expect.anything());
  });

  it('add forwards the canonical, the aliases and the flags', async () => {
    const { run } = cli();
    await run('add', 'Ashlr.AI', 'Ashler', 'Ashlar', '--category', 'brand', '--never', 'sauce', '--json');
    expect(h.runAdd).toHaveBeenCalledWith(
      'Ashlr.AI',
      ['Ashler', 'Ashlar'],
      expect.objectContaining({ category: 'brand', never: ['sauce'], json: true }),
      expect.anything(),
    );
  });

  it('rm is the remove alias', async () => {
    const { run } = cli();
    await run('rm', 'Ashlr.AI', '--alias', 'Ashler');
    expect(h.runRemove).toHaveBeenCalledWith('Ashlr.AI', expect.objectContaining({ alias: 'Ashler' }), expect.anything());
  });

  it('list and its ls alias reach runList with paging and filters', async () => {
    const { run } = cli();
    await run('ls', '--category', 'brand', '--query', 'ash', '--offset', '5', '--limit', '10', '--full');
    expect(h.runList).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'brand', query: 'ash', offset: 5, limit: 10, full: true }),
      expect.anything(),
    );
    await run('terms', '--json');
    expect(h.runList).toHaveBeenLastCalledWith(expect.objectContaining({ json: true }), expect.anything());
  });

  it('normalize takes its text as words and its matchers as flags', async () => {
    const { run } = cli();
    await run('normalize', 'meet', 'ashler', '--min-confidence', '0.5', '--no-phonetic', '--diff');
    expect(h.runNormalize).toHaveBeenCalledWith(
      ['meet', 'ashler'],
      expect.objectContaining({ minConfidence: '0.5', phonetic: false, diff: true }),
      expect.anything(),
    );
  });

  it('harvest forwards the root and the write flags', async () => {
    const { run } = cli();
    await run('harvest', '/repo', '--add', '--yes', '--dry-run', '--symbols');
    expect(h.runHarvest).toHaveBeenCalledWith(
      '/repo',
      expect.objectContaining({ add: true, yes: true, dryRun: true, symbols: true }),
      expect.anything(),
    );
  });

  it('export forwards the format and the output options', async () => {
    const { run } = cli();
    await run('export', 'json', '--out', '/tmp/x.json', '--category', 'brand', 'person');
    expect(h.runExport).toHaveBeenCalledWith(
      'json',
      expect.objectContaining({ out: '/tmp/x.json', category: ['brand', 'person'] }),
      expect.anything(),
    );
  });

  it('path reaches runPath', async () => {
    const { run } = cli();
    await run('path', '--json');
    expect(h.runPath).toHaveBeenCalledWith({ json: true }, expect.anything());
  });

  it('learn lets "->" through as a word instead of rejecting it as an option', async () => {
    const { run } = cli();
    await run('learn', 'Ashler', '->', 'Ashlr.AI', '--project', '--dry-run');
    expect(h.runLearn).toHaveBeenCalledWith(
      ['Ashler', '->', 'Ashlr.AI'],
      expect.objectContaining({ project: true, dryRun: true }),
      expect.anything(),
    );
  });

  it('stats reaches runStats', async () => {
    const { run } = cli();
    await run('stats', '--json');
    expect(h.runStats).toHaveBeenCalledWith({ json: true }, expect.anything());
  });

  it('terms add merges the parent --json wherever it appears', async () => {
    const { run } = cli();
    // commander claims a flag both levels define for the parent; the action
    // merges optsWithGlobals so `terms add ... --json` still sees it.
    await run('terms', 'add', 'locus', '--heard', 'Lucas', '--json');
    expect(h.runTermsAdd).toHaveBeenCalledWith(
      'locus',
      expect.objectContaining({ heard: ['Lucas'], json: true }),
      expect.anything(),
    );
    await run('terms', '--json', 'add', 'locus', '--heard', 'Lucas');
    expect(h.runTermsAdd).toHaveBeenLastCalledWith('locus', expect.objectContaining({ json: true }), expect.anything());
  });

  it('pending accept merges the parent --json wherever it appears', async () => {
    const { run } = cli();
    await run('pending', 'accept', 'deadbeef', '--json');
    expect(h.runPendingAccept).toHaveBeenCalledWith(['deadbeef'], expect.objectContaining({ json: true }), expect.anything());
    await run('pending', '--json', 'accept', 'deadbeef');
    expect(h.runPendingAccept).toHaveBeenLastCalledWith(['deadbeef'], expect.objectContaining({ json: true }), expect.anything());
  });

  it('a bare pending lists; pending list is the same call', async () => {
    const { run } = cli();
    await run('pending');
    expect(h.runPendingList).toHaveBeenCalledOnce();
    await run('pending', 'list', '--json');
    expect(h.runPendingList).toHaveBeenLastCalledWith(expect.objectContaining({ json: true }), expect.anything());
  });

  it('doctor routes: plain to runDoctor, --fix to runDoctorFix, --apply alone to the refusal', async () => {
    const { run } = cli();
    await run('doctor', '--json');
    expect(h.runDoctor).toHaveBeenCalledWith(expect.objectContaining({ json: true }), expect.anything());
    expect(h.runDoctorFix).not.toHaveBeenCalled();

    await run('doctor', '--fix', '--apply');
    expect(h.runDoctorFix).toHaveBeenCalledWith(expect.objectContaining({ fix: true, apply: true }), expect.anything());

    await run('doctor', '--apply', '--json');
    expect(h.refuseApplyWithoutFix).toHaveBeenCalledWith(expect.anything(), true);
    expect(process.exitCode).toBe(1);
  });

  it('mcp and hook reach their entry mains', async () => {
    const { run } = cli();
    await run('mcp');
    expect(h.mcpMain).toHaveBeenCalledOnce();
    await run('hook');
    expect(h.hookMain).toHaveBeenCalledWith([]);
  });

  it('daemon maps its flags onto DaemonCommandOptions', async () => {
    const { run } = cli();
    await run('daemon', '--once', '--interval', '500', '--backend', 'pbcopy', '--paste', '--json', '--cwd', '/repo');
    expect(h.runDaemonCommand).toHaveBeenCalledWith(
      expect.objectContaining({ once: true, intervalMs: 500, backend: 'pbcopy', paste: true, json: true, cwd: '/repo' }),
    );
  });

  it('voice reaches runVoiceCli with the parsed opts and command', async () => {
    const { run, program } = cli();
    await run('voice', '--toggle');
    expect(h.runVoiceCli).toHaveBeenCalledWith(
      program,
      expect.anything(),
      expect.objectContaining({ toggle: true }),
      expect.anything(),
    );
  });

  it('install forwards the client; install-claude is the hidden same thing', async () => {
    const { run } = cli();
    await run('install', 'claude', '--scope', 'user', '--json');
    expect(h.runInstall).toHaveBeenCalledWith('claude', expect.objectContaining({ scope: 'user', json: true }), expect.anything());
    await run('install-claude', '--apply');
    expect(h.runInstall).toHaveBeenLastCalledWith('claude', expect.objectContaining({ apply: true }), expect.anything());
  });

  it('uninstall forwards the client and flags', async () => {
    const { run } = cli();
    await run('uninstall', 'cursor', '--dry-run', '--scope', 'project');
    expect(h.runUninstall).toHaveBeenCalledWith(
      'cursor',
      expect.objectContaining({ dryRun: true, scope: 'project' }),
      expect.anything(),
    );
  });

  it('trust and untrust forward the target', async () => {
    const { run } = cli();
    await run('trust', '/repo/.lexicon.yaml', '--yes');
    expect(h.runTrust).toHaveBeenCalledWith(
      '/repo/.lexicon.yaml',
      expect.objectContaining({ yes: true }),
      expect.anything(),
      expect.anything(),
    );
    await run('untrust', '/repo/.lexicon.yaml');
    expect(h.runUntrust).toHaveBeenCalledWith('/repo/.lexicon.yaml', expect.anything(), expect.anything());
  });

  it('import forwards the file and the format argument', async () => {
    const { run, program } = cli();
    await run('import', 'words.csv', 'csv', '--project');
    expect(h.runImportCli).toHaveBeenCalledWith(
      program,
      expect.anything(),
      'words.csv',
      'csv',
      expect.objectContaining({ project: true }),
    );
  });

  it('setup reaches runSetupCli', async () => {
    const { run, program } = cli();
    await run('setup', '--yes', '--clients', 'none');
    expect(h.runSetupCli).toHaveBeenCalledWith(program, expect.anything(), expect.objectContaining({ yes: true, clients: 'none' }));
  });

  it('suggest reaches runSuggest; edit and review reach cmd-review', async () => {
    const { run } = cli();
    await run('suggest', '--harvest');
    expect(h.runSuggest).toHaveBeenCalledWith(expect.objectContaining({ harvest: true }), expect.anything());
    await run('review', '--never-hit');
    expect(h.runReview).toHaveBeenCalledWith(expect.objectContaining({ neverHit: true }), expect.anything());
    await run('edit', '--project');
    expect(h.runEdit).toHaveBeenCalledWith(expect.objectContaining({ project: true }), expect.anything());
  });

  it('test-select forwards the file list without a done() round trip', async () => {
    const { run } = cli();
    await run('test-select', 'src/core/store.ts', 'tests/store.test.ts');
    expect(h.runTestSelect).toHaveBeenCalledWith(['src/core/store.ts', 'tests/store.test.ts'], expect.anything(), expect.anything());
  });
});

describe('exit code propagation', () => {
  it('a handler nonzero code becomes process.exitCode; 0 leaves it alone', async () => {
    h.runRemove.mockResolvedValueOnce(1);
    const { run } = cli();
    await run('remove', 'Nope');
    expect(process.exitCode).toBe(1);
    await run('remove', 'Ashlr.AI');
    expect(process.exitCode).toBe(1);
    h.runList.mockResolvedValueOnce(0);
    await run('list');
    expect(process.exitCode).toBe(1); // still the earlier failure; success does not reset it
  });
});

describe('option parsers refuse before a handler runs', () => {
  it.each([
    [['daemon', '--backend', 'bogus'], /unknown clipboard backend "bogus"; expected one of:/],
    [['daemon', '--interval', '0'], /option '--interval <ms>' argument '0' is invalid/],
    [['list', '--offset', '-1'], /option '--offset <n>' argument '-1' is invalid/],
    [['list', '--limit', '0'], /option '--limit <n>' argument '0' is invalid/],
    [['suggest', '--limit', String(SUGGEST_MAX_LIMIT + 1)], /at most/],
    [['serve', '--port', '70000'], /expected a port between 0 and 65535/],
  ])('lexicon %s is rejected by commander', async (args, pattern) => {
    const { run } = cli();
    await expect(run(...args)).rejects.toThrow(pattern);
    for (const fn of Object.values(h)) expect(fn).not.toHaveBeenCalled();
  });
});

describe('semantic error hints', () => {
  it('lexicon edit <term> explains edit opens the whole file', async () => {
    const { run } = cli();
    const err = await run('edit', 'Ashlr.AI').then(
      () => { throw new Error('parseAsync resolved'); },
      (e: unknown) => e,
    );
    expect((err as Error).message).toContain(
      'error: lexicon edit takes no term: it opens the whole lexicon file in $VISUAL/$EDITOR. To change one term: lexicon add <canonical> <alias...>, or lexicon remove <term>',
    );
    expect((err as Error).message).toContain('(it takes no arguments, only options; see: lexicon edit --help)');
    expect(h.runEdit).not.toHaveBeenCalled();
  });
});
