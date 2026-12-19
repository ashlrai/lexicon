#!/usr/bin/env node
/**
 * Replaces dist/cli/run.js (tsc's output) with one esbuild bundle of src/cli/run.ts,
 * and dist/cli/index.js with one of src/cli/index.ts.
 *
 * `lexicon` loaded about 200 separate files per run (95 of them zod's, 64 of
 * those its locales) and spent most of its CPU time resolving and compiling
 * them. Bundled, `lexicon list` takes about 45% less CPU. Code splitting keeps
 * each lazy `import()` of a command handler a separate chunk under
 * dist/cli/chunks, so `--help` does not parse all of it.
 *
 * index.js is bundled too, without splitting: its few static imports (the
 * compile-cache helper, the XDG path it needs, tiny util leaves) plus the
 * small modules it loads lazily (the fast-read check, the JSON flag parser,
 * package.json's version, the daemon client) used to be eight separate
 * uncached files ahead of every command. Inlined they are one read, and the
 * lazy `import()`s still defer to first use -- `./run.js` stays external so
 * the command bundle is not duplicated inside it. `bin/lexicon` still points
 * at dist/cli/index.js, so the shebang has to survive (esbuild keeps it).
 *
 * Bundling also rewrites `import.meta.url`: the `isMainModule()` guards of
 * the MCP server and the hook compare `process.argv[1]` with their own URL,
 * and stay false inside either bundle because `bin/lexicon` still enters
 * through dist/cli/index.js, not the file a guarded module got inlined into.
 * Run after `tsc` (`npm run build`).
 */
import { build } from 'esbuild';
import { readdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { banner, builtinsViaRequire, lazyAjvProvider, lazyCommanderChildProcess, sideEffectFreeSrc } from './bundle-shared.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = resolve(root, 'dist/cli/run.js');

await build({
  absWorkingDir: root,
  entryPoints: [resolve(root, 'src/cli/run.ts')],
  outdir: resolve(root, 'dist/cli'),
  entryNames: 'run',
  chunkNames: 'chunks/[name]-[hash]',
  splitting: true,
  allowOverwrite: true,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  banner: { js: banner },
  legalComments: 'none',
  minify: false,
  sourcemap: false,
  logLevel: 'warning',
  // No builtins-via-require here: with code splitting its CJS facade leaves
  // `(await import('node:crypto')).createHash` undefined, and a CLI run has no
  // hook-sized startup budget to win back.
  plugins: [sideEffectFreeSrc, lazyCommanderChildProcess],
});
const chunks = readdirSync(resolve(root, 'dist/cli/chunks')).length;
process.stdout.write(`dist/cli/run.js  ${(statSync(outfile).size / 1024).toFixed(0)} KB + ${chunks} chunks\n`);

// The entry point: every import stays inside the bundle except ./run.js,
// which is the bundle built above (and chunks/*, reached only through it).
await build({
  absWorkingDir: root,
  entryPoints: [resolve(root, 'src/cli/index.ts')],
  outfile: resolve(root, 'dist/cli/index.js'),
  allowOverwrite: true,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  banner: { js: banner },
  legalComments: 'none',
  minify: false,
  sourcemap: false,
  logLevel: 'warning',
  external: ['./run.js'],
  plugins: [sideEffectFreeSrc],
});
process.stdout.write(`dist/cli/index.js  ${(statSync(resolve(root, 'dist/cli/index.js')).size / 1024).toFixed(0)} KB\n`);

const mcpOutfile = resolve(root, 'dist/mcp/server.js');
await build({
  absWorkingDir: root,
  entryPoints: [resolve(root, 'src/mcp/server.ts')],
  outfile: mcpOutfile,
  allowOverwrite: true,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  banner: { js: banner },
  legalComments: 'none',
  minify: false,
  sourcemap: false,
  logLevel: 'warning',
  // builtinsViaRequire is safe here only because there is no code splitting
  // (the note above the run.js build). The plugin bundle proves the trio.
  plugins: [sideEffectFreeSrc, builtinsViaRequire, lazyAjvProvider],
});
process.stdout.write(`dist/mcp/server.js  ${(statSync(mcpOutfile).size / 1024).toFixed(0)} KB\n`);
