/**
 * What an MCP client and a shell user can rely on from `lexicon-mcp`: the
 * `--version` / `--help` flags answer without starting the stdio server, a
 * lexicon file that does not parse reaches a resource or prompt reader with the
 * fix (not the bare parse error), and a call to a tool that does not exist is
 * a protocol error, not an `isError` result.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cliFlagOutput, createServer } from '../src/mcp/server.js';
import { readPackageVersion } from '../src/mcp/shared.js';

describe('cliFlagOutput', () => {
  it('answers --version and -v with the package version', () => {
    expect(cliFlagOutput(['--version'])).toBe(readPackageVersion());
    expect(cliFlagOutput(['-v'])).toBe(readPackageVersion());
    expect(readPackageVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('answers --help and -h with a usage line that names the binary', () => {
    for (const flag of ['--help', '-h']) expect(cliFlagOutput([flag])).toMatch(/^Usage: lexicon-mcp /);
  });

  it('prefers the version when both are given, and answers nothing for no flags', () => {
    expect(cliFlagOutput(['--help', '--version'])).toBe(readPackageVersion());
    expect(cliFlagOutput([])).toBeUndefined();
    expect(cliFlagOutput(['--stdio'])).toBeUndefined();
  });
});

describe('MCP server over a lexicon file that does not parse', () => {
  let dir: string;
  let saved: string | undefined;

  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-mcp-contract-')));
    const file = path.join(dir, 'lexicon.yaml');
    await fs.writeFile(file, 'version: 1\nterms: [this is: not: valid\n');
    saved = process.env.LEXICON_PATH;
    process.env.LEXICON_PATH = file;
  });

  afterEach(async () => {
    if (saved === undefined) delete process.env.LEXICON_PATH;
    else process.env.LEXICON_PATH = saved;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const server = createServer({ cwd: dir });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      return await fn(client);
    } finally {
      await client.close();
      await server.close();
    }
  }

  it('a resource read says which file is broken and what fixes it', async () => {
    const err = await withClient((c) => c.readResource({ uri: 'lexicon://me' })).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain('lexicon.yaml');
    expect(err?.message).toContain('Nothing was read or changed');
    expect(err?.message).toContain('lexicon edit');
  });

  it('a prompt read carries the same fix', async () => {
    const err = await withClient((c) => c.getPrompt({ name: 'voice-context' })).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain('Nothing was read or changed');
  });

  it('calling a tool that is not registered is a protocol error naming the tool', async () => {
    await expect(withClient((c) => c.callTool({ name: 'delete_everything', arguments: {} }))).rejects.toThrow(/Unknown tool: delete_everything/);
  });
});
