#!/usr/bin/env node
/**
 * Replaces dist/cli/run.js (tsc's output) with one esbuild bundle of src/cli/run.ts.
 *
 * `lexicon` loaded about 200 separate files per run (95 of them zod's, 64 of
 * those its locales) and spent most of its CPU time resolving and compiling
 * them. Bundled, `lexicon list` takes about 45% less CPU. dist/cli/index.js
 * stays tsc output: it answers `--version` and the daemon fast path before
 * loading run.js. Code splitting keeps each lazy `import()` of a command handler
 * a separate chunk under dist/cli/chunks, so `--help` does not parse all of it.
 *
 * Because the bundle is not the entry file, the `isMainModule()` guards of the
 * MCP server and the hook, which compare `process.argv[1]` with their own
 * `import.meta.url`, stay false inside it. Run after `tsc` (`npm run build`).
 */
import { build } from 'esbuild';
import { readdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { banner, sideEffectFreeSrc } from './bundle-shared.mjs';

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
  plugins: [sideEffectFreeSrc],
});
const chunks = readdirSync(resolve(root, 'dist/cli/chunks')).length;
process.stdout.write(`dist/cli/run.js  ${(statSync(outfile).size / 1024).toFixed(0)} KB + ${chunks} chunks\n`);
