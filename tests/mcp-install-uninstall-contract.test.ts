/**
 * install_client / uninstall_client as an agent drives them over MCP, against
 * real files in a temp repo (project scope, so no user config is touched):
 * preview writes nothing, apply writes once and is idempotent, uninstall keeps
 * a server the user named `lexicon` themselves, and a scope the client lacks
 * is refused with advice an agent can act on.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer } from '../src/mcp/server.js';

let repo: string;
let home: string;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-mcpinst-')));
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-mcpinst-home-')));
  await fs.mkdir(path.join(repo, '.git'), { recursive: true });
  for (const key of ['LEXICON_PATH', 'LEXICON_TRUST_ALL', 'LEXICON_CWD']) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.LEXICON_PATH = path.join(home, 'lexicon.yaml');
});

afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  await fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string; json?: Record<string, unknown> }> {
  const server = createServer({ cwd: repo });
  const client = new Client({ name: 'test', version: '0' });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  await client.connect(c);
  try {
    const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content?: { text?: string }[] };
    const text = (result.content ?? []).map((p) => p.text ?? '').join('\n');
    let json: Record<string, unknown> | undefined;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      /* an error message, not JSON */
    }
    return { isError: result.isError === true, text, ...(json ? { json } : {}) };
  } finally {
    await client.close();
    await server.close();
  }
}

const cursorFile = (): string => path.join(repo, '.cursor', 'mcp.json');
const exists = (p: string): Promise<boolean> => fs.access(p).then(() => true, () => false);

describe('install_client', () => {
  it('previews by default and writes nothing', async () => {
    const r = await call('install_client', { client: 'cursor', scope: 'project' });
    expect(r.isError).toBe(false);
    expect(r.json).toMatchObject({ client: 'cursor', scope: 'project', applied: false, ok: true, written: [] });
    expect(String(r.json?.next)).toMatch(/apply: true/);
    expect(await exists(cursorFile())).toBe(false);
  });

  it('applies once, then reports the second apply as unchanged', async () => {
    const first = await call('install_client', { client: 'cursor', scope: 'project', apply: true });
    expect(first.json).toMatchObject({ applied: true, ok: true });
    expect(first.json?.written).toEqual([{ file: cursorFile(), outcome: 'created' }]);
    const config = JSON.parse(await fs.readFile(cursorFile(), 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(config.mcpServers)).toContain('lexicon');
    const before = await fs.readFile(cursorFile(), 'utf8');

    const second = await call('install_client', { client: 'cursor', scope: 'project', apply: true });
    expect(second.json?.written).toEqual([{ file: cursorFile(), outcome: 'unchanged' }]);
    expect(await fs.readFile(cursorFile(), 'utf8')).toBe(before);
  });

  it('keeps the user’s other servers when it adds its own', async () => {
    await fs.mkdir(path.dirname(cursorFile()), { recursive: true });
    await fs.writeFile(cursorFile(), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
    const r = await call('install_client', { client: 'cursor', scope: 'project', apply: true });
    expect(r.json?.written).toEqual([{ file: cursorFile(), outcome: 'updated' }]);
    const config = JSON.parse(await fs.readFile(cursorFile(), 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(config.mcpServers).sort()).toEqual(['lexicon', 'other']);
  });

  it('refuses project scope for a client with no project config, in terms of this tool', async () => {
    const r = await call('install_client', { client: 'windsurf', scope: 'project', apply: true });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/call install_client again without scope/);
    expect(r.text).not.toMatch(/--project/);
  });
});

describe('uninstall_client', () => {
  it('is a dry run by default and removes only on apply', async () => {
    await call('install_client', { client: 'cursor', scope: 'project', apply: true });

    const dry = await call('uninstall_client', { client: 'cursor', scope: 'project' });
    expect(dry.json).toMatchObject({ applied: false, ok: true });
    expect(dry.json?.changes).toEqual([expect.objectContaining({ outcome: 'removed' })]);
    expect(JSON.parse(await fs.readFile(cursorFile(), 'utf8')).mcpServers).toHaveProperty('lexicon');

    const real = await call('uninstall_client', { client: 'cursor', scope: 'project', apply: true });
    expect(real.json).toMatchObject({ applied: true, ok: true });
    expect(String(real.json?.next)).toMatch(/restart or reload/);
    const after = JSON.parse(await fs.readFile(cursorFile(), 'utf8')) as { mcpServers?: Record<string, unknown> };
    expect(after.mcpServers ?? {}).not.toHaveProperty('lexicon');
  });

  it('leaves a server the user named lexicon themselves, and says so', async () => {
    await fs.mkdir(path.dirname(cursorFile()), { recursive: true });
    const mine = { mcpServers: { lexicon: { command: 'my-own-server', args: ['--flag'] } } };
    await fs.writeFile(cursorFile(), JSON.stringify(mine));
    const r = await call('uninstall_client', { client: 'cursor', scope: 'project', apply: true });
    expect(r.json?.changes).toEqual([expect.objectContaining({ outcome: 'kept' })]);
    expect(JSON.parse(await fs.readFile(cursorFile(), 'utf8'))).toEqual(mine);
  });

  it('with nothing installed, says there is nothing to remove', async () => {
    const dry = await call('uninstall_client', { client: 'cursor', scope: 'project' });
    expect(dry.json).toMatchObject({ ok: true });
    expect(dry.json?.changes).toEqual([expect.objectContaining({ outcome: 'absent' })]);
    expect(String(dry.json?.next)).toMatch(/nothing of lexicon's to remove/);
    const applied = await call('uninstall_client', { client: 'cursor', scope: 'project', apply: true });
    expect(applied.json).toMatchObject({ ok: true, applied: true });
    expect(applied.json).not.toHaveProperty('next');
    expect(await exists(cursorFile())).toBe(false);
  });

  it('refuses project scope for a client with no project config, in terms of this tool', async () => {
    const r = await call('uninstall_client', { client: 'claude-desktop', scope: 'project' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/call uninstall_client again without scope/);
  });
});
