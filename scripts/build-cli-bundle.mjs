#!/usr/bin/env node
/**
 * Replaces dist/cli/run.js and dist/mcp/server.js (tsc's output) with esbuild
 * bundles of src/cli/run.ts and src/mcp/server.ts.
 *
 * `lexicon` loaded about 200 separate files per run (95 of them zod's, 64 of
 * those its locales) and spent most of its CPU time resolving and compiling
 * them. Bundled, `lexicon list` takes about 45% less CPU. dist/cli/index.js
 * stays tsc output: it answers `--version` and the daemon fast path before
 * loading run.js. Code splitting keeps each lazy `import()` of a command handler
 * a separate chunk under dist/cli/chunks, so `--help` does not parse all of it.
 *
 * `lexicon-mcp` had the same loader churn: one file, with the plugin bundle's
 * builtins-via-require and lazy-Ajv rewrites, starts about 25% faster and,
 * behind dist/mcp/npm-entry.js (the bin, which enables the compile cache
 * first), reuses the compiled code across client restarts. The server bundle
 * gets no splitting: with one entry there is nothing to split off, and the
 * tools' lazy core imports stay lazy through esbuild's deferred inits.
 *
 * Because neither bundle is its entry file (run.js loads under index.js, the
 * server bundle under npm-entry.js), the `isMainModule()` guards of the MCP
 * server and the hook, which compare `process.argv[1]` with their own
 * `import.meta.url`, stay false inside them -- except that dist/mcp/server.js
 * is also still runnable directly (`node dist/mcp/server.js`, `npm run mcp`),
 * where the guard is true and it starts the server itself. Run after `tsc`
 * (`npm run build`).
 */
import { build } from 'esbuild';
import { readdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { banner, builtinsViaRequire, lazyAjvProvider, sideEffectFreeSrc } from './bundle-shared.mjs';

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
