#!/usr/bin/env node
/**
 * Builds the self-contained Claude Code plugin entry points:
 *
 *   plugin/mcp-main.mjs    <- src/mcp/server.ts
 *   plugin/mcp-server.mjs  <- src/mcp/plugin-entry.ts (enables Node's
 *                             compile cache, then imports mcp-main.mjs)
 *   plugin/hook-main.mjs   <- src/hooks/user-prompt-submit.ts
 *   plugin/hook.mjs        <- src/hooks/plugin-entry.ts (enables Node's
 *                             compile cache, then imports hook-main.mjs)
 *
 * Every dependency (zod, yaml, the MCP SDK, double-metaphone, ...) is inlined,
 * so a bare `git clone` of the plugin (which is what `claude plugin install`
 * produces: no `npm install`, no dist/) runs with nothing but Node >= 20.
 *
 * The output is committed. CI rebuilds it and fails when it differs from the
 * checked-in files (`npm run check:bundle`), so run `npm run build:bundle`
 * after touching anything the two entry points import.
 *
 * Left unminified on purpose: the committed files should stay inspectable.
 */
import { build } from 'esbuild';
import { hookBundleFixes } from './hook-bundle-fixes.mjs';
import { banner, builtinsViaRequire, lazyAjvProvider, sideEffectFreeSrc } from './bundle-shared.mjs';
import { statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const entryPoints = {
  'mcp-main': resolve(root, 'src/mcp/server.ts'),
  'mcp-server': resolve(root, 'src/mcp/plugin-entry.ts'),
  'hook-main': resolve(root, 'src/hooks/user-prompt-submit.ts'),
  hook: resolve(root, 'src/hooks/plugin-entry.ts'),
};

const options = {
  absWorkingDir: root,
  entryPoints,
  outdir: resolve(root, 'plugin'),
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  // The entry files' own `#!/usr/bin/env node` line is preserved above the banner.
  banner: { js: banner },
  legalComments: 'none',
  minify: false,
  sourcemap: false,
  logLevel: 'warning',
  plugins: [sideEffectFreeSrc, builtinsViaRequire, lazyAjvProvider],
};

const { 'hook-main': hookMain, ...otherEntries } = entryPoints;
await build({ ...options, entryPoints: otherEntries });
await build({ ...options, entryPoints: { 'hook-main': hookMain },
  plugins: [...options.plugins, hookBundleFixes] });

for (const name of Object.keys(entryPoints)) {
  const file = resolve(root, 'plugin', `${name}.mjs`);
  const kb = (statSync(file).size / 1024).toFixed(0);
  process.stdout.write(`plugin/${name}.mjs  ${kb} KB\n`);
}
