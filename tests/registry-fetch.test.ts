/**
 * Community pack registry over the network, through the real default fetch
 * (`lexicon pack search/add --registry <url>`). Every other registry suite
 * injects its own fetcher, so nothing exercised the path a user actually hits:
 * a loopback HTTP server stands in for the registry here (plain http:// is
 * allowed only from this machine). Plus the parts of the index and pack
 * review bar no other suite pins: duplicate refs, search ranking, and the
 * capitalized-word and alias guards.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_REGISTRY_FILE_BYTES,
  downloadPack,
  findRegistryEntry,
  installRegistryPack,
  loadRegistryIndex,
  parsePackText,
  searchRegistryIndex,
  sha256Hex,
  validateCommunityPack,
} from '../src/core/index.js';
import type { RegistryIndex, RegistryIndexEntry } from '../src/core/index.js';
import { HARVEST_STOPLIST } from '../src/core/harvest.js';
import { STOPLIST } from '../src/core/stoplist.js';

const PACK = `name: cardiology
title: Cardiology terms
description: Heart words.
version: 1
author: example
homepage: https://example.com/cardiology
terms:
  - canonical: Metoprolol
    aliases: [metropolol]
    category: brand
  - canonical: Echocardiogram
    aliases: [echo cardiogram]
    category: product
`;

function indexFor(packBytes: string, url = './packs/cardiology.yaml'): string {
  return [
    'version: 1',
    'packs:',
    '  - author: example',
    '    name: cardiology',
    '    title: Cardiology terms',
    '    description: Heart words.',
    '    version: "1"',
    '    terms: 2',
    '    aliases: 2',
    `    checksum: ${sha256Hex(Buffer.from(packBytes))}`,
    `    url: ${url}`,
    '',
  ].join('\n');
}

type Route = (req: http.IncomingMessage, res: http.ServerResponse) => void;

let server: http.Server | undefined;
let dir: string;

/** Serve `routes` on 127.0.0.1 and return the base URL. Unknown paths are 404. */
async function serve(routes: Record<string, Route>): Promise<string> {
  server = http.createServer((req, res) => {
    const route = routes[req.url ?? ''];
    if (route) route(req, res);
    else res.writeHead(404).end('not here');
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const text = (body: string): Route => (_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/yaml' }).end(body);
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'lexicon-registry-fetch-'));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('a registry served over HTTP, through the default fetch', () => {
  it('loads the index, resolves a relative pack URL against it, and installs the verified pack', async () => {
    const base = await serve({
      '/v1/index.yaml': text(indexFor(PACK)),
      '/v1/packs/cardiology.yaml': text(PACK),
    });
    const source = `${base}/v1/index.yaml`;
    const loaded = await loadRegistryIndex(source);
    expect(loaded.base).toBe(`${base}/v1/`);
    const entry = findRegistryEntry(loaded.index, 'example/cardiology');

    const bytes = await downloadPack(entry, loaded.base);
    expect(bytes.toString('utf8')).toBe(PACK);

    const globalPath = path.join(dir, 'lexicon.yaml');
    const result = await installRegistryPack(entry, loaded.base, source, { globalPath });
    expect(result.ref).toBe('example/cardiology');
    const written = readFileSync(globalPath, 'utf8');
    expect(written).toContain('Metoprolol');
    expect(written).toContain('Echocardiogram');
  });

  it('refuses a served pack whose bytes differ from the checksum the index vouches for', async () => {
    const base = await serve({
      '/index.yaml': text(indexFor(PACK)),
      '/packs/cardiology.yaml': text(PACK.replace('metropolol', 'metoprolo')),
    });
    const loaded = await loadRegistryIndex(`${base}/index.yaml`);
    const entry = findRegistryEntry(loaded.index, 'example/cardiology');
    const globalPath = path.join(dir, 'lexicon.yaml');
    await expect(installRegistryPack(entry, loaded.base, `${base}/index.yaml`, { globalPath })).rejects.toThrow(/checksum mismatch for example\/cardiology/);
    expect(() => readFileSync(globalPath)).toThrow();
  });

  it('refuses a response whose declared Content-Length is over the limit without waiting for the body', async () => {
    const base = await serve({
      '/index.yaml': (_req, res) => {
        // Declares more than the cap, sends a few bytes and then stalls: only
        // the header can end this quickly.
        res.writeHead(200, { 'Content-Length': String(MAX_REGISTRY_FILE_BYTES + 1) });
        res.write('version: 1\n');
      },
    });
    const t0 = Date.now();
    await expect(loadRegistryIndex(`${base}/index.yaml`)).rejects.toThrow(/exceeds the \d+ byte limit/);
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it('says which address failed and with what status, and suggests a local index', async () => {
    const base = await serve({});
    await expect(loadRegistryIndex(`${base}/missing.yaml`)).rejects.toThrow(/GET http:\/\/127\.0\.0\.1:\d+\/missing\.yaml failed \(HTTP 404\)/);
  });

  it('an empty response is an invalid index, not an empty registry', async () => {
    const base = await serve({ '/index.yaml': (_req, res) => res.writeHead(200).end() });
    await expect(loadRegistryIndex(`${base}/index.yaml`)).rejects.toThrow(/invalid registry index at http:\/\/127\.0\.0\.1:\d+\/index\.yaml/);
  });

  // Catches: fetch follows redirects, so an https index could land on plain
  // http:// elsewhere and the downgraded bytes would vouch for every checksum.
  it('refuses a fetch that was redirected to plain http on another host', async () => {
    const fetchMock = vi.fn(async () => {
      const res = new Response(indexFor(PACK), { status: 200 });
      Object.defineProperty(res, 'url', { value: 'http://mirror.example/index.yaml' });
      return res;
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(loadRegistryIndex('https://registry.example/index.yaml')).rejects.toThrow(/refusing http:\/\/mirror\.example/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('accepts a redirect that stays on https', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      const res = new Response(indexFor(PACK), { status: 200 });
      Object.defineProperty(res, 'url', { value: 'https://cdn.registry.example/index.yaml' });
      return res;
    }));
    const { index } = await loadRegistryIndex('https://registry.example/index.yaml');
    expect(index.packs.map((p) => p.ref)).toEqual(['example/cardiology']);
  });
});

describe('registry index content', () => {
  it('refuses an index that lists the same author/name twice', async () => {
    const one = indexFor(PACK).split('\n').slice(2).join('\n');
    const base = await serve({ '/index.yaml': text(`version: 1\npacks:\n${one}${one}`) });
    await expect(loadRegistryIndex(`${base}/index.yaml`)).rejects.toThrow(/"example\/cardiology" is listed twice/);
  });

  it('search ranks a ref match over title, author and description matches, then alphabetically', () => {
    const entry = (author: string, name: string, title: string, description: string): RegistryIndexEntry => ({
      ref: `${author}/${name}`, author, name, title, description,
      homepage: '', version: '1', terms: 1, aliases: 1, checksum: '0'.repeat(64), url: './x.yaml',
    });
    const index: RegistryIndex = {
      packs: [
        entry('zed', 'notes', 'Plain', 'all about heart words'),
        entry('heartco', 'misc', 'Misc', ''),
        entry('acme', 'stuff', 'Heart surgery', ''),
        entry('beta', 'heart', 'B', ''),
        entry('alpha', 'heart-extra', 'A', ''),
        entry('other', 'none', 'Nothing', 'unrelated'),
      ],
    };
    expect(searchRegistryIndex(index, '  HEART ').map((e) => e.ref)).toEqual([
      'alpha/heart-extra',
      'beta/heart',
      'heartco/misc',
      'acme/stuff',
      'zed/notes',
    ]);
    expect(searchRegistryIndex(index, 'zzz')).toEqual([]);
  });
});

describe('community pack review bar', () => {
  const packWith = (terms: string): ReturnType<typeof parsePackText> =>
    parsePackText(`name: review\ntitle: Review\ndescription: d\nversion: 1\nauthor: someone\nhomepage: https://example.com\nterms:\n${terms}`, 'review.yaml', 'review');

  it('blocks an alias that is an everyday word, but not a multi-word alias containing one', () => {
    const { errors } = validateCommunityPack(packWith('  - canonical: Kubectl\n    aliases: [the, cube control]\n'));
    expect(errors).toEqual(['alias "the" of "Kubectl" is an ordinary English word and would rewrite everyday prose']);
  });

  it('blocks a canonical that is an ordinary capitalized word even when the English stoplist misses it', () => {
    const word = [...HARVEST_STOPLIST].find((w) => !STOPLIST.has(w.toLowerCase()));
    if (word === undefined) throw new Error('every harvest stopword is also on the English stoplist; pick another guard to pin');
    const { errors } = validateCommunityPack(packWith(`  - canonical: ${word}\n    aliases: [${word.toLowerCase()}x]\n`));
    expect(errors).toEqual([`"${word}" is an ordinary capitalized word and would rewrite everyday prose; drop it`]);
  });

  it('passes a multi-word canonical made of everyday words', () => {
    const { errors } = validateCommunityPack(packWith('  - canonical: The Lab\n    aliases: [the lap]\n'));
    expect(errors).toEqual([]);
  });
});
