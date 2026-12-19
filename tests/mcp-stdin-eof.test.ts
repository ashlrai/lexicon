import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

async function withServer(check: (server: ReturnType<typeof startServer>) => Promise<void>, keepAlive = false): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'lexicon-mcp-eof-'));
  const server = startServer(home, keepAlive);
  try {
    await check(server);
  } finally {
    if (server.child.exitCode === null && server.child.signalCode === null) server.child.kill('SIGKILL');
    await server.exited;
    await rm(home, { recursive: true, force: true });
  }
}

function startServer(home: string, keepAlive: boolean) {
  // Model outstanding work so natural event-loop exhaustion cannot hide a
  // missing EOF handler. The real server must explicitly finish shutdown.
  const preload = keepAlive ? ['--import', 'data:text/javascript,setInterval(() => {}, 60000)'] : [];
  const child = spawn(process.execPath, [...preload, '--import', 'tsx', 'src/mcp/server.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      LEXICON_PATH: join(home, '.config/lexicon/lexicon.yaml'),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  let stderr = '';
  const ready = new Promise<void>((resolve, reject) => {
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.includes('server started (stdio)')) resolve();
    });
    exited.then(() => reject(new Error(`Server exited before startup: ${stderr}`)), reject);
  });
  let stdout = '';
  const waiting = new Map<number, (message: { result?: unknown; error?: unknown }) => void>();
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
    let nl: number;
    while ((nl = stdout.indexOf('\n')) !== -1) {
      const line = stdout.slice(0, nl).trim();
      stdout = stdout.slice(nl + 1);
      if (!line) continue;
      const message = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
      if (typeof message.id === 'number') waiting.get(message.id)?.(message);
    }
  });
  let nextId = 1;
  /** Send one JSON-RPC request and resolve with its response. */
  const request = (method: string, params: unknown): Promise<{ result?: unknown; error?: unknown }> => {
    const id = nextId++;
    const answer = new Promise<{ result?: unknown; error?: unknown }>((resolve) => waiting.set(id, resolve));
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return answer;
  };
  return { child, exited, ready, home, request };
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('MCP stdin lifecycle', () => {
  it('exits successfully within 5s when the host closes stdin', async () => {
    await withServer(async ({ child, ready, exited }) => {
      await within(ready, 20_000);
      child.stdin.end();
      expect(await within(exited, 5000)).toEqual({ code: 0, signal: null });
    });
  });

  it('exits on EOF even when outstanding work keeps the event loop alive', async () => {
    await withServer(async ({ child, ready, exited }) => {
      await within(ready, 20_000);
      child.stdin.end();
      expect(await within(exited, 5000)).toEqual({ code: 0, signal: null });
    }, true);
  });

  it('stays alive for 2s while stdin is open, then exits on EOF', async () => {
    await withServer(async ({ child, ready, exited }) => {
      await within(ready, 20_000);
      expect(await Promise.race([exited.then(() => 'exited'), delay(2000, 'alive')])).toBe('alive');
      child.stdin.end();
      expect(await within(exited, 5000)).toEqual({ code: 0, signal: null });
    });
  });

  // Catches: the exit on disconnect killed the hit-count write a normalize had just started.
  it('a host that disconnects right after normalize_transcript answers still gets its hit counted', async () => {
    await withServer(async ({ child, ready, exited, home, request }) => {
      const dir = join(home, '.config/lexicon');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'lexicon.yaml'), 'version: 1\nterms:\n  - canonical: Ashlr.AI\n    aliases: [Ashler]\n');
      await within(ready, 20_000);
      await within(
        request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'eof-test', version: '0' } }),
        20_000,
      );
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      const answer = await within(request('tools/call', { name: 'normalize_transcript', arguments: { text: 'ask Ashler about it' } }), 20_000);
      child.stdin.end();
      expect(JSON.stringify(answer.result)).toContain('ask Ashlr.AI about it');
      expect(await within(exited, 10_000)).toEqual({ code: 0, signal: null });
      const hits = JSON.parse(await readFile(join(dir, 'hits.json'), 'utf8')) as { global: Record<string, number> };
      expect(Object.values(hits.global)).toEqual([1]);
    });
  });
});
