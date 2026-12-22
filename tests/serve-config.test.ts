/**
 * Behavior of `serve.json` handling (src/serve/config.ts): recording the port
 * without losing hand edits, the token generator, the lock, the URL builder,
 * and the owner-only mode the token file keeps.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_HOST, DEFAULT_PORT } from '../src/serve/defaults.js';
import {
  EXTENSION_ORIGIN_PREFIXES,
  FOREIGN_HEALTH_ERROR,
  SERVE_STATUS_HINTS,
  ensureServeConfig,
  generateToken,
  getServePath,
  isOriginAllowed,
  readServeConfig,
  readServeConfigResult,
  recordServePort,
  serveUrl,
  withServeConfigLock,
  writeServeConfig,
  type ServeConfig,
} from '../src/serve/config.js';

let dir: string;
let opts: { globalPath: string };

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-serve-config-')));
  opts = { globalPath: path.join(dir, 'lexicon.yaml') };
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const fallback = (): ServeConfig => ({ port: DEFAULT_PORT, token: 'a'.repeat(32), createdAt: '2026-01-01T00:00:00.000Z' });

describe('generateToken', () => {
  it('makes 32 hex characters, a different one each time, that the reader accepts', async () => {
    const a = generateToken();
    const b = generateToken();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
    await writeServeConfig({ ...fallback(), token: a }, opts);
    expect((await readServeConfig(opts))?.token).toBe(a);
  });
});

describe('serveUrl', () => {
  it('builds an http URL, defaulting to the default host, and brackets IPv6', () => {
    expect(serveUrl(41733)).toBe(`http://${DEFAULT_HOST}:41733`);
    expect(serveUrl(8080, '127.0.0.1')).toBe('http://127.0.0.1:8080');
    expect(serveUrl(8080, 'localhost')).toBe('http://localhost:8080');
    expect(serveUrl(8080, '::1')).toBe('http://[::1]:8080');
  });
});

describe('recordServePort', () => {
  it('creates serve.json from the fallback when none exists, with the new port', async () => {
    const config = await recordServePort(5000, fallback(), opts);
    expect(config).toEqual({ ...fallback(), port: 5000 });
    expect(await readServeConfig(opts)).toEqual(config);
  });

  it('changes only the port of an existing file: token, hand-added origins and unknown keys survive', async () => {
    const token = 'b'.repeat(40);
    await fs.mkdir(path.dirname(getServePath(opts)), { recursive: true });
    await fs.writeFile(
      getServePath(opts),
      JSON.stringify({ port: 41733, token, createdAt: '2026-02-02T00:00:00.000Z', allowedOrigins: ['https://app.example'], note: 'hand edited' }),
    );
    // The fallback holds a stale token: the file's own wins.
    const config = await recordServePort(6000, fallback(), opts);
    expect(config).toMatchObject({ port: 6000, token, allowedOrigins: ['https://app.example'] });
    const onDisk = JSON.parse(await fs.readFile(getServePath(opts), 'utf8')) as Record<string, unknown>;
    expect(onDisk).toMatchObject({ port: 6000, token, note: 'hand edited', allowedOrigins: ['https://app.example'] });
  });

  it('replaces a file with no usable token by the fallback', async () => {
    await fs.writeFile(getServePath(opts), JSON.stringify({ port: 1, token: 'short' }));
    const config = await recordServePort(7000, fallback(), opts);
    expect(config).toEqual({ ...fallback(), port: 7000 });
    expect((await readServeConfigResult(opts)).status).toBe('ok');
  });

  it('leaves a file that is not valid JSON alone', async () => {
    await fs.writeFile(getServePath(opts), '{ nope');
    const config = await recordServePort(7000, fallback(), opts);
    expect(config).toEqual({ ...fallback(), port: 7000 });
    expect(await fs.readFile(getServePath(opts), 'utf8')).toBe('{ nope');
  });

  it('keeps every write whole when run concurrently', async () => {
    await writeServeConfig(fallback(), opts);
    await Promise.all([1111, 2222, 3333, 4444, 5555].map((p) => recordServePort(p, fallback(), opts)));
    const result = await readServeConfigResult(opts);
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect([1111, 2222, 3333, 4444, 5555]).toContain(result.config.port);
      expect(result.config.token).toBe(fallback().token);
    }
  });
});

describe('withServeConfigLock', () => {
  it('runs sections one at a time, is re-entrant and returns the section result', async () => {
    let active = 0;
    let maxActive = 0;
    await Promise.all(
      Array.from({ length: 5 }, () =>
        withServeConfigLock(async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 5));
          active--;
        }, opts),
      ),
    );
    expect(maxActive).toBe(1);
    expect(await withServeConfigLock(() => withServeConfigLock(async () => 'inner', opts), opts)).toBe('inner');
  });
});

describe('serve.json permissions', () => {
  it.skipIf(process.platform === 'win32')('is written 0600, and an existing world-readable one is tightened on reuse', async () => {
    const config = await ensureServeConfig(opts);
    expect((await fs.stat(getServePath(opts))).mode & 0o777).toBe(0o600);

    await fs.chmod(getServePath(opts), 0o644);
    expect(await ensureServeConfig(opts)).toEqual(config);
    expect((await fs.stat(getServePath(opts))).mode & 0o777).toBe(0o600);
  });
});

describe('isOriginAllowed', () => {
  it('always allows the extension schemes, allows listed exact origins and never honours *', () => {
    for (const prefix of EXTENSION_ORIGIN_PREFIXES) expect(isOriginAllowed(`${prefix}abcdef`)).toBe(true);
    expect(isOriginAllowed('https://app.example', ['https://app.example'])).toBe(true);
    expect(isOriginAllowed('https://app.example.evil', ['https://app.example'])).toBe(false);
    expect(isOriginAllowed('https://anything.example', ['*'])).toBe(false);
    expect(isOriginAllowed(undefined, ['https://app.example'])).toBe(false);
  });
});

describe('status wording', () => {
  it('has a next step for each way /health fails', () => {
    expect(Object.keys(SERVE_STATUS_HINTS).sort()).toEqual(['down', 'failing', 'foreign']);
    expect(SERVE_STATUS_HINTS.down).toContain('lexicon serve');
    expect(FOREIGN_HEALTH_ERROR).toContain('lexicon serve');
  });
});
