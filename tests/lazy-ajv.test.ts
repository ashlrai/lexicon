/**
 * The MCP SDK's Server builds an Ajv instance in its constructor, which the
 * Lexicon server never needs (no elicitation, no tool output schemas). The
 * plugin bundle swaps the SDK's provider for one that builds Ajv on the first
 * `getValidator` call (scripts/bundle-shared.mjs, `lazyAjvProvider`). This
 * bundles a bare SDK Server with that plugin and checks both halves: nothing
 * is built at construction, and the lazy provider still validates like the
 * SDK's own (same result shapes, same error text).
 */
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { banner, builtinsViaRequire, lazyAjvProvider } from '../scripts/bundle-shared.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe('lazyAjvProvider', () => {
  it('builds Ajv on first use, not when the Server is constructed', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-lazy-ajv-'));
    dirs.push(dir);
    const outfile = path.join(dir, 'probe.mjs');
    await build({
      absWorkingDir: ROOT,
      stdin: {
        resolveDir: ROOT,
        sourcefile: 'probe.ts',
        loader: 'ts',
        contents: `
          import { Server } from '@modelcontextprotocol/sdk/server/index.js';
          const server = new Server({ name: 't', version: '1' }, { capabilities: {} });
          const provider = (server as any)._jsonSchemaValidator;
          const before = provider._ajv === undefined;
          const check = provider.getValidator({ type: 'string' });
          console.log(JSON.stringify({ before, after: provider._ajv !== undefined, ok: check('a'), bad: check(1) }));
        `,
      },
      outfile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      banner: { js: banner },
      logLevel: 'silent',
      plugins: [builtinsViaRequire, lazyAjvProvider],
    });
    const r = spawnSync(process.execPath, [outfile], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    const out = JSON.parse(r.stdout) as { before: boolean; after: boolean; ok: unknown; bad: { valid: boolean; data: unknown; errorMessage: string } };
    expect(out.before).toBe(true);
    expect(out.after).toBe(true);
    expect(out.ok).toEqual({ valid: true, data: 'a' });
    expect(out.bad.valid).toBe(false);
    expect(out.bad.errorMessage).toMatch(/must be string/);
  });

  it('keeps parent and local schema references distinct in the committed MCP bundle', () => {
    // fast-uri 3.1.9 preserves leading parent segments when resolving relative
    // schema IDs. An older bundled copy collapses both IDs to item.json.
    const bundle = pathToFileURL(path.join(ROOT, 'plugin', 'mcp-main.mjs')).href;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { createServer } from ${JSON.stringify(bundle)};
      const server = createServer();
      try {
        const check = server.server._jsonSchemaValidator.getValidator({
          $id: 'root.json',
          $defs: {
            parent: { $id: '../item.json', type: 'string' },
            local: { $id: 'item.json', type: 'number' },
          },
          type: 'object',
          properties: {
            parent: { $ref: '../item.json' },
            local: { $ref: 'item.json' },
          },
          required: ['parent', 'local'],
        });
        console.log(JSON.stringify([
          check({ parent: 'value', local: 1 }).valid,
          check({ parent: 1, local: 'value' }).valid,
        ]));
      } finally {
        await server.close();
      }
    `], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([true, false]);
  });
});
