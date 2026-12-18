import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

// Strip ambient runtime environment variables so a developer's or runner's
// shell settings never leak into test expectations (tests that exercise these
// variables set them explicitly). Test-harness knobs (LEXICON_E2E_DIST,
// LEXICON_SKIP_E2E, LEXICON_VITEST_MAX_WORKERS, LEXICON_AUDIT_REPORT) stay.
for (const key of [
  'LEXICON_PATH',
  'LEXICON_CWD',
  'LEXICON_TRUST_ALL',
  'LEXICON_DEBUG',
  'LEXICON_QUEUE_CORRECTIONS',
  'LEXICON_HARVEST_ROOTS',
  'LEXICON_REGISTRIES',
  'LEXICON_WHISPER_MODELS',
  'LEXICON_SERVE_LABEL',
  'CODEX_HOME',
  'GEMINI_CLI_HOME',
  'CLAUDE_CONFIG_DIR',
]) {
  delete process.env[key];
}

// The browser-extension suites and the XML export check run under jsdom, whose
// undici build needs Node 22+.
// jsdom is a dev-only dependency, so on older runtimes we skip those files.
const nodeMajor = Number(process.versions.node.split('.')[0]);

// Cap the unit project's worker pool. Vitest's default is one worker per core,
// and fleet hosts run many jobs at once: on an 18-core Mac a single `npm test`
// spawned 17 forks, and several concurrent runs pushed the host to a load
// average of ~150 with 0% idle CPU and ~28% system time, which slowed every job.
// Four workers matches the phantom repo's unit-lane cap. Hosted 4-core runners
// are unaffected (their default is already 3). LEXICON_VITEST_MAX_WORKERS
// overrides it (1-32).
const configuredUnitWorkers = Number(process.env['LEXICON_VITEST_MAX_WORKERS']);
const unitMaxWorkers =
  Number.isInteger(configuredUnitWorkers) && configuredUnitWorkers >= 1 && configuredUnitWorkers <= 32
    ? configuredUnitWorkers
    : Math.max(1, Math.min(4, availableParallelism() - 1));

// Wall-clock assertions run after the parallel pool. The atomic write tests
// also use short lock deadlines that compete with other suites for disk I/O.
const PERF_FILES = [
  'tests/atomic.test.ts',
  'tests/code-spans.test.ts',
  'tests/matcher-perf.test.ts',
  'tests/matcher-linear-perf.test.ts',
  'tests/enumeration-paragraph.test.ts',
  'tests/suggest-terms-perf.test.ts',
];

// Suites that listen on the machine-wide expander address. On Windows that is
// one named pipe per user (\\.\pipe\lexicon-expander-<user>, see
// defaultExpanderSocketPath), which ignores HOME and the XDG variables a test
// stubs, so any `lexicon list|ls|stats|path|export` another worker spawns
// meanwhile is answered by this suite's resident or fake daemon instead of
// running itself. fast-client.test.ts's "success" peer answers every request
// with exit code 3, which is how compile-cache.test.ts saw `lexicon path` exit
// 3 on windows-latest whenever the two files overlapped. They run alone, after
// every other group.
const MACHINE_WIDE_FILES = ['tests/daemon/fast-client.test.ts'];

export default defineConfig({
  // The extension imports examples/lexicon.example.yaml as text (esbuild's
  // text loader in scripts/build-extension.mjs); the same here, so a suite can
  // load the Options page as it ships.
  plugins: [
    {
      name: 'yaml-as-text',
      enforce: 'pre',
      transform(code: string, id: string) {
        return id.endsWith('.yaml') ? { code: `export default ${JSON.stringify(code)};`, map: null } : undefined;
      },
    },
  ],
  test: {
    environment: 'node',
    // Vitest's default is 5s. Several suites do real filesystem work (mkdtemp,
    // atomic writes, recursive rm) and NTFS plus Defender make each of those
    // several times slower than on APFS or ext4: `installPack` and the setup
    // walkthroughs came in at 3.6-5.1s on windows-latest against ~300ms on a
    // Mac, so they were timing out on their own slowness rather than failing.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['tests/**/*.test.ts', 'src/**/*.test.ts', 'bench/**/*.test.ts'],
          exclude: ['**/node_modules/**', ...(nodeMajor < 22 ? ['tests/extension.test.ts', 'tests/extension-api-health.test.ts', 'tests/extension-frames.test.ts', 'tests/extension-editing.test.ts', 'tests/extension-storage-write.test.ts', 'tests/exporters-xml.test.ts'] : []), ...PERF_FILES, ...MACHINE_WIDE_FILES],
          maxWorkers: unitMaxWorkers,
          sequence: { groupOrder: 0 },
        },
      },
      {
        // A timing bound measured while other workers saturate the CPU tests the
        // runner's load, not the code (the 20 ms matcher case read 21.96 ms on a
        // busy ubuntu node 20 runner and passes alone). groupOrder 1 starts this
        // project only after the `unit` group has finished, and one forked worker
        // with no file parallelism keeps perf files from contending with each
        // other. Plain `npm test` still runs it; the bounds are unchanged.
        extends: true,
        test: {
          name: 'perf',
          include: PERF_FILES,
          pool: 'forks',
          fileParallelism: false,
          maxWorkers: 1,
          sequence: { groupOrder: 1 },
        },
      },
      {
        // groupOrder 2: nothing else is running, so no other CLI can reach the
        // daemons these files start on the shared expander address.
        extends: true,
        test: {
          name: 'machine-wide',
          include: MACHINE_WIDE_FILES,
          pool: 'forks',
          fileParallelism: false,
          maxWorkers: 1,
          sequence: { groupOrder: 2 },
        },
      },
    ],
  },
});
