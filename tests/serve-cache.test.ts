/**
 * The local API's request URL parsing and its lexicon cache: a request
 * target starting with `//`, a load that races a write's invalidation, and
 * file identity on case-insensitive filesystems (win32, darwin), simulated by
 * passing the platform.
 */
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/** When set, the next loadLexicon call reads the files, then waits for this before returning. */
const gate = vi.hoisted(() => ({
  hold: undefined as Promise<void> | undefined,
  loaded: undefined as (() => void) | undefined,
  /** The cwd of every loadLexicon call, in order. */
  loads: [] as Array<string | undefined>,
}));

vi.mock('../src/core/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/core/index.js')>();
  return {
    ...real,
    loadLexicon: async (...args: Parameters<typeof real.loadLexicon>) => {
      const hold = gate.hold;
      gate.hold = undefined;
      gate.loads.push(args[0]?.cwd);
      const result = await real.loadLexicon(...args);
      if (hold) {
        gate.loaded?.();
        await hold;
      }
      return result;
    },
  };
});

import { addTerm } from '../src/core/index.js';
import { canonicalFile, createServer, requestUrl } from '../src/serve/server.js';
import type { LexiconHttpServer, ServeStartInfo } from '../src/serve/server.js';

let home: string;
let globalPath: string;
let srv: LexiconHttpServer;
let info: ServeStartInfo;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-serve-cache-')));
  globalPath = path.join(home, '.config', 'lexicon', 'lexicon.yaml');
  const cwd = path.join(home, 'work');
  await fs.mkdir(cwd, { recursive: true });
  for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'LEXICON_PATH', 'LEXICON_TRUST_ALL']) savedEnv[key] = process.env[key];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = path.join(home, '.config');
  process.env.LEXICON_PATH = globalPath;
  delete process.env.LEXICON_TRUST_ALL;
  await addTerm({ canonical: 'Ashlr.AI', aliases: ['Ashler'], category: 'brand' }, { globalPath });
  // A long reload interval, so whatever is cached is what the next request sees.
  srv = createServer({ port: 0, cwd, globalPath, quiet: true, version: '9.9.9', reloadMs: 60_000 });
  info = await srv.start();
});

afterAll(async () => {
  await srv.stop();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function api(method: string, route: string, body?: unknown): Promise<Response> {
  return fetch(`${info.url}${route}`, {
    method,
    headers: { Authorization: `Bearer ${info.token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

/** A raw request, so the target goes out exactly as written (fetch would normalise `//`). */
function rawGet(target: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: info.port, path: target, method: 'GET', headers: { Authorization: `Bearer ${info.token}` } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('requestUrl', () => {
  it('keeps a path that starts with // as the path, not a host', () => {
    expect(new URL('//health', 'http://localhost').pathname).toBe('/'); // the bug: host "health"
    const url = requestUrl('//health?cwd=/x');
    expect(url.host).toBe('localhost');
    expect(url.pathname).toBe('//health');
    expect(url.searchParams.get('cwd')).toBe('/x');
    expect(requestUrl('//evil.example/terms').host).toBe('localhost');
    expect(requestUrl('//evil.example/terms').pathname).toBe('//evil.example/terms');
  });

  it('reads an ordinary target, an absolute-form one, and falls back to / for anything else', () => {
    expect(requestUrl('/health').pathname).toBe('/health');
    expect(requestUrl(undefined).pathname).toBe('/');
    const abs = requestUrl('http://other.example/lexicon?x=1');
    expect(abs.host).toBe('localhost');
    expect(abs.pathname).toBe('/lexicon');
    expect(abs.search).toBe('?x=1');
    expect(requestUrl('*').pathname).toBe('/');
    expect(requestUrl('health').pathname).toBe('/');
  });

  it('answers GET //health as an unknown path, not as GET /', async () => {
    const r = await rawGet('//health');
    expect(r.status).toBe(404);
    const ok = await rawGet('/health');
    expect(ok.status).toBe(200);
  });
});

async function withCacheServer(
  run: (ctx: {
    home: string;
    api: (method: string, route: string, body?: unknown) => Promise<Response>;
  }) => Promise<void>,
): Promise<void> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-serve-cache-case-')));
  const gp = path.join(dir, '.config', 'lexicon', 'lexicon.yaml');
  const cwd = path.join(dir, 'work');
  await fs.mkdir(cwd, { recursive: true });
  await addTerm({ canonical: 'Ashlr.AI', aliases: ['Ashler'], category: 'brand' }, { globalPath: gp });
  const server = createServer({ port: 0, cwd, globalPath: gp, quiet: true, version: '9.9.9', reloadMs: 60_000 });
  const started = await server.start();
  const call = (method: string, route: string, body?: unknown): Promise<Response> =>
    fetch(`${started.url}${route}`, {
      method,
      headers: { Authorization: `Bearer ${started.token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  try {
    await run({ home: dir, api: call });
  } finally {
    await server.stop();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

describe('lexicon cache', () => {
  it('reuses the cached lexicon for repeated reads of unchanged data', async () => {
    await withCacheServer(async ({ home: dir, api: call }) => {
      const cwd = path.join(dir, 'unchanged');
      await fs.mkdir(cwd, { recursive: true });
      const health = `/health?cwd=${encodeURIComponent(cwd)}`;
      const loadsOfCwd = (): number => gate.loads.filter((loadedCwd) => loadedCwd === cwd).length;

      const first = await call('GET', health);
      expect(first.status).toBe(200);
      const firstBody = await first.json();
      expect(firstBody).toMatchObject({ terms: 1 });
      expect(loadsOfCwd()).toBe(1);

      const second = await call('GET', health);
      expect(second.status).toBe(first.status);
      expect(await second.json()).toEqual(firstBody);
      expect(loadsOfCwd()).toBe(1);
    });
  });

  it('does not cache a load that started before a write and finished after its invalidation', async () => {
    await withCacheServer(async ({ home: dir, api: call }) => {
      // A cwd nothing has loaded yet, so the first request misses the cache.
      const cwd = path.join(dir, 'race');
      await fs.mkdir(cwd, { recursive: true });
      const health = `/health?cwd=${encodeURIComponent(cwd)}`;
      let release!: () => void;
      gate.hold = new Promise<void>((r) => (release = r));
      const started = new Promise<void>((r) => (gate.loaded = r));
      // A load reads the one-term lexicon, then is held.
      const stale = call('GET', health);
      await started;
      gate.loaded = undefined;
      // The write lands and clears the cache while that load is in flight.
      const add = await call('POST', '/add', { canonical: 'Vercel', aliases: ['versel'], cwd });
      expect(add.status).toBe(200);
      release();
      const staleBody = (await (await stale).json()) as { terms: number };
      expect(staleBody.terms).toBe(1);
      // The next request sees the write, not the old lexicon the held load read.
      const fresh = (await (await call('GET', health)).json()) as { terms: number };
      expect(fresh.terms).toBe(2);
    });
  });
});

describe('lexicon cache eviction', () => {
  // Catches: the per-cwd cache evicted the first cwd put in, not the least
  // recently used, so the server's busiest directory was reloaded every time
  // 32 other directories had been asked for once.
  it('evicts the least recently used cwd, not the first one loaded', async () => {
    await withCacheServer(async ({ home: dir, api: call }) => {
      const dirs: string[] = [];
      for (let i = 0; i < 33; i++) {
        const d = path.join(dir, 'lru', `d${i}`);
        await fs.mkdir(d, { recursive: true });
        dirs.push(d);
      }
      const hot = path.join(dir, 'lru', 'hot');
      await fs.mkdir(hot, { recursive: true });
      const health = (d: string): Promise<Response> => call('GET', `/health?cwd=${encodeURIComponent(d)}`);
      const loadsOf = (d: string): number => gate.loads.filter((c) => c === d).length;
      expect((await health(hot)).status).toBe(200);
      // 31 others fill the cache to its 32 entries; the hot cwd is used between each.
      for (const d of dirs.slice(0, 31)) {
        expect((await health(d)).status).toBe(200);
        expect((await health(hot)).status).toBe(200);
      }
      expect(loadsOf(hot)).toBe(1);
      // A 33rd cwd evicts one entry: the least recently used is dirs[0].
      expect((await health(dirs[31])).status).toBe(200);
      expect((await health(hot)).status).toBe(200);
      expect(loadsOf(hot)).toBe(1);
      const before = loadsOf(dirs[0]);
      expect((await health(dirs[0])).status).toBe(200);
      expect(loadsOf(dirs[0])).toBe(before + 1);
    });
  });
});

describe('canonicalFile', () => {
  const missing = (): string => {
    throw new Error('ENOENT');
  };

  it('treats paths differing only in case as one file on win32', () => {
    expect(canonicalFile('C:\\Users\\Me\\repo\\.lexicon.yaml', 'win32', missing)).toBe(
      canonicalFile('c:\\users\\me\\REPO\\.Lexicon.yaml', 'win32', missing),
    );
    expect(canonicalFile('C:\\Users\\Me\\repo\\..\\repo\\.lexicon.yaml', 'win32', missing)).toBe('c:\\users\\me\\repo\\.lexicon.yaml');
  });

  it('treats paths differing in case or Unicode normalisation as one file on darwin', () => {
    const nfc = '/Users/Me/Caf\u00e9/.lexicon.yaml';
    const nfd = '/users/me/CAFE\u0301/.lexicon.yaml';
    expect(canonicalFile(nfc, 'darwin', missing)).toBe(canonicalFile(nfd, 'darwin', missing));
  });

  it('keeps case on linux, where it names another file', () => {
    expect(canonicalFile('/home/me/A.yaml', 'linux', missing)).not.toBe(canonicalFile('/home/me/a.yaml', 'linux', missing));
  });

  it('folds the realpath result, so a symlinked spelling still matches', () => {
    const real = (p: string): string => (p.toLowerCase().includes('link') ? 'C:\\Real\\Lexicon.yaml' : p);
    expect(canonicalFile('C:\\Link\\lexicon.yaml', 'win32', real)).toBe(canonicalFile('c:\\REAL\\lexicon.yaml', 'win32', missing));
  });
});
