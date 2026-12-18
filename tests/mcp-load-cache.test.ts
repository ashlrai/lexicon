/**
 * The resident server's stamp-gated load (server.ts): one `LoadedLexicon` per
 * load-options pair is served while the files it came from are unchanged, and
 * the next call reads fresh when one moves. `hits.json` is stamped only for a
 * load that hydrates counts, so a normalize's own bookkeeping write cannot make
 * the next normalize re-read the lexicon. The real core runs here with
 * `loadLexicon` spied, so the counts below are the file reads themselves.
 */
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getHitsPath, loadLexicon } from '../src/core/index.js';
import { createServer } from '../src/mcp/server.js';

vi.mock('../src/core/index.js', async (original) => {
  const real = await original<typeof import('../src/core/index.js')>();
  return { ...real, loadLexicon: vi.fn(real.loadLexicon) };
});

const LEXICON_V1 = `version: 1
terms:
  - canonical: Ashlr.AI
    aliases: [Ashler]
    category: brand
`;

const LEXICON_V2 = `${LEXICON_V1}  - canonical: Kubernetes
    aliases: [cuber netties]
    category: product
`;

let dir: string;
let lexPath: string;
let server: McpServer;
let client: Client;

const loads = () => vi.mocked(loadLexicon).mock.calls.length;
const norm = (text: string) => client.callTool({ name: 'normalize_transcript', arguments: { text } });
const listTerms = () => client.callTool({ name: 'list_terms', arguments: {} });

async function waitForFile(file: string): Promise<void> {
  for (let tries = 0; tries < 100; tries += 1) {
    try {
      await access(file);
      return;
    } catch {
      await delay(10);
    }
  }
  throw new Error(`timed out waiting for ${file}`);
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'lexicon-mcp-load-cache-'));
  lexPath = path.join(dir, 'lexicon.yaml');
  process.env.LEXICON_PATH = lexPath;
  await writeFile(lexPath, LEXICON_V1);
  server = createServer({ cwd: dir });
  client = new Client({ name: 'load-cache-test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  vi.mocked(loadLexicon).mockClear();
});

afterEach(async () => {
  await client.close();
  await server.close();
  delete process.env.LEXICON_PATH;
  // A background hits write may still be landing; retry around it.
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('stamp-gated load', () => {
  it('serves one loaded lexicon until a stamped file moves', async () => {
    await norm('tell ashler to ship it');
    await norm('ask ashler again');
    expect(loads()).toBe(1);

    // A hand edit moves the lexicon file: the next call reads fresh and the
    // correction it returns is the new term's.
    await writeFile(lexPath, LEXICON_V2);
    const reply = await norm('deploy to cuber netties');
    expect(loads()).toBe(2);
    expect(JSON.stringify(reply)).toContain('Kubernetes');

    await norm('deploy to cuber netties once more');
    expect(loads()).toBe(2);
  });

  it('does not stamp hits.json for a load that skips counts', async () => {
    await norm('tell ashler to ship it');
    expect(loads()).toBe(1);
    // normalize counted the match in the background; wait for the write to land.
    await waitForFile(getHitsPath({ cwd: dir }));

    // hits.json moved, but normalize's load does not stamp it: cache still hits.
    await norm('no names in this sentence');
    expect(loads()).toBe(1);

    // A hydrated load stamps hits.json (and is a separate cache key), so it
    // reads once on its first call and is served from the cache after.
    await listTerms();
    expect(loads()).toBe(2);
    await listTerms();
    expect(loads()).toBe(2);
  });
});
