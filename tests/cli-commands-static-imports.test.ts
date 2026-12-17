/**
 * `lexicon list`, `add`, `normalize`, `export` and `path` all load
 * src/cli/commands.ts, so whatever that module imports statically is paid by
 * the commands people run most. It used to re-export `doctor` and `install`
 * and import the review walkthrough, which put the voice model downloader,
 * the serve config, `node:crypto` and `node:stream` (nine more files, about
 * 155 KB) in front of every one of them.
 *
 * This walks the static import graph esbuild sees (type-only imports are
 * already gone, dynamic `import()` edges are not followed) and fails when a
 * handler that belongs to another command is reachable again.
 */
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Every module reachable from `entry` through `import ... from` statements alone. */
async function staticImportsOf(entry: string): Promise<Set<string>> {
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: [entry],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outdir: 'unused',
    logLevel: 'silent',
  });
  const inputs = result.metafile.inputs;
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const edge of inputs[file]?.imports ?? []) {
      if (edge.kind === 'import-statement') queue.push(edge.path);
    }
  }
  return seen;
}

describe('src/cli/commands.ts static imports', () => {
  it('reaches the core but no other command handler, and neither crypto nor streams', async () => {
    const reached = await staticImportsOf('src/cli/commands.ts');
    // The walk works: the things `list` does need are there.
    expect(reached).toContain('src/core/store.ts');
    expect(reached).toContain('src/cli/io.ts');
    const unwanted = [...reached].filter((file) =>
      /^src\/cli\/(cmd-[a-z-]+|claude-settings|doctor-[a-z-]+|companions|phantom-presence)\.ts$/.test(file) ||
      /^src\/(voice|serve|daemon|mcp|hooks)\//.test(file) ||
      /^node:(crypto|stream|stream\/promises|readline\/promises)$/.test(file),
    );
    // src/serve/info.ts is the core's own dependency-free description of the HTTP API.
    expect(unwanted.filter((file) => file !== 'src/serve/info.ts')).toEqual([]);
  });
});
