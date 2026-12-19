/**
 * The fix an actionable error carries (`nextStep`) reaches every surface, not
 * only the CLI: an MCP tool or resource error, a local API error body, and
 * the CLI's own refusal of an untrusted project write. Before, the MCP server
 * and `lexicon serve` showed the message alone and dropped the command that
 * fixes it.
 */
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer as createMcpServer } from '../src/mcp/server.js';
import { errorMessageWithFix, guarded, textResult } from '../src/mcp/shared.js';
import { createServer as createHttpServer } from '../src/serve/server.js';
import { PROJECT_TRUST_NEXT_STEP, fail } from '../src/cli/io.js';
import type { IO } from '../src/cli/args.js';
import { ProjectTrustError } from '../src/core/store.js';
import { actionableError } from '../src/util/errors.js';

const NOT_REGULAR_STEP = 'point LEXICON_PATH at a regular YAML file';

let dir: string;
let globalPath: string;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-nextstep-')));
  // A directory where the lexicon file should be: the store refuses it with
  // an actionableError whose nextStep names LEXICON_PATH.
  globalPath = path.join(dir, 'lexicon.yaml');
  await fs.mkdir(globalPath);
  for (const key of ['LEXICON_PATH', 'LEXICON_TRUST_ALL', 'LEXICON_CWD']) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.LEXICON_PATH = globalPath;
});

afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('errorMessageWithFix', () => {
  it('adds the nextStep of an actionable error on a second line', () => {
    expect(errorMessageWithFix(actionableError('unknown thing "x"', 'run lexicon list'))).toBe('unknown thing "x"\nNext step: run lexicon list');
  });

  it('leaves a plain error, or one whose message already holds the step, unchanged', () => {
    expect(errorMessageWithFix(new Error('boom'))).toBe('boom');
    expect(errorMessageWithFix('boom')).toBe('boom');
    expect(errorMessageWithFix(actionableError('boom; run lexicon doctor', 'run lexicon doctor'))).toBe('boom; run lexicon doctor');
  });

  it('keeps the unreadable-lexicon fix for a file that does not parse', () => {
    const text = errorMessageWithFix(actionableError('Failed to parse lexicon YAML at /x/lexicon.yaml: bad', 'ignored'));
    expect(text).toContain('lexicon edit');
    expect(text).not.toContain('Next step: ignored');
  });

  it('guarded turns a thrown actionable error into an isError result with its step', async () => {
    const result = await guarded(() => {
      throw actionableError('pack "x" has no terms', 'pick another pack (lexicon pack list)');
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'pack "x" has no terms\nNext step: pick another pack (lexicon pack list)' }]);
    expect((await guarded(() => textResult('ok'))).isError).toBe(false);
  });
});

describe('MCP server', () => {
  async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const server = createMcpServer({ cwd: dir });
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

  it('a tool error names the fix the store gave', async () => {
    const result = (await withClient((c) => c.callTool({ name: 'list_terms', arguments: {} }))) as { isError?: boolean; content?: { text?: string }[] };
    expect(result.isError).toBe(true);
    const text = (result.content ?? []).map((c) => c.text ?? '').join('\n');
    expect(text).toContain('not a regular file');
    expect(text).toContain(`Next step: ${NOT_REGULAR_STEP}`);
  });

  it('a resource error names it too', async () => {
    await expect(withClient((c) => c.readResource({ uri: 'lexicon://me' }))).rejects.toThrow(NOT_REGULAR_STEP);
  });
});

describe('local API', () => {
  it('sends nextStep with the error to a caller holding the token, never to an anonymous one', async () => {
    const server = createHttpServer({ port: 0, globalPath, quiet: true, log: () => {} });
    const info = await server.start();
    try {
      const authed = await fetch(`${info.url}/lexicon`, { headers: { Authorization: `Bearer ${info.token}` } });
      expect(authed.status).toBe(500);
      const body = (await authed.json()) as { error: string; nextStep?: string };
      expect(body.error).toContain('not a regular file');
      expect(body.nextStep).toContain(NOT_REGULAR_STEP);

      const anonymous = await fetch(`${info.url}/health`);
      expect(anonymous.status).toBe(500);
      expect(await anonymous.json()).toEqual({ error: 'internal error (the lexicon serve log has the detail)' });
    } finally {
      await server.stop();
    }
  });

  it('a taken port says how to run on a free one', async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const port = (blocker.address() as net.AddressInfo).port;
    await fs.rmdir(globalPath);
    const server = createHttpServer({ port, globalPath, quiet: true });
    try {
      const err = await server.start().then(
        () => undefined,
        (e: unknown) => e as Error & { nextStep?: string },
      );
      expect(err?.message).toContain(`port ${port} is already in use`);
      expect(err?.nextStep).toContain('lexicon serve --port 0');
    } finally {
      await server.stop();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

// A lexicon folder the user cannot write: the lock beside the lexicon is
// refused with Node's bare `EACCES: permission denied, open '<lock>'`. The
// CLI read it as a sentence with the chmod step; the MCP tools and the local
// API passed Node's text through with no step at all.
describe('a bare Node system error', () => {
  const lockFolderFix = (folder: string): string => `make that folder writable by you (chmod u+w ${folder})`;
  const runsAsRoot = typeof process.getuid === 'function' && process.getuid() === 0;

  async function lockedFolder(): Promise<{ folder: string; lexicon: string }> {
    const folder = path.join(dir, 'locked');
    await fs.mkdir(folder);
    const lexicon = path.join(folder, 'lexicon.yaml');
    await fs.writeFile(lexicon, 'version: 1\nterms: []\n');
    return { folder, lexicon };
  }

  it('errorMessageWithFix reads as the CLI sentence with the errno step', () => {
    const lock = path.join(dir, 'gone', 'lexicon.yaml.lock');
    const err = Object.assign(new Error(`EACCES: permission denied, open '${lock}'`), { code: 'EACCES', syscall: 'open', path: lock });
    expect(errorMessageWithFix(err)).toBe(
      `could not open ${lock}: permission denied (EACCES)\nNext step: ask the user to fix it: permission denied creating a file in ${path.dirname(lock)}: ` +
        `${lockFolderFix(path.dirname(lock))}, or point LEXICON_PATH at a file in a folder you own; check with: lexicon doctor`,
    );
    // An error's own step still wins over the errno table.
    expect(errorMessageWithFix(Object.assign(actionableError('custom', 'do this'), { code: 'EACCES' }))).toBe('custom\nNext step: do this');
  });

  it.skipIf(runsAsRoot)('an MCP write tool names the folder to fix', async () => {
    const { folder, lexicon } = await lockedFolder();
    process.env.LEXICON_PATH = lexicon;
    await fs.chmod(folder, 0o555);
    const server = createMcpServer({ cwd: dir });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = (await client.callTool({ name: 'add_term', arguments: { canonical: 'Ashlr.AI', aliases: ['Ashler'] } })) as { isError?: boolean; content?: { text?: string }[] };
      expect(result.isError).toBe(true);
      const text = (result.content ?? []).map((c) => c.text ?? '').join('\n');
      expect(text).toMatch(/^could not open .*lexicon\.yaml\.lock: permission denied \(EACCES\)\n/);
      expect(text).toContain(`Next step: ask the user to fix it: permission denied creating a file in ${folder}`);
      expect(text).not.toMatch(/^EACCES:/);
    } finally {
      await client.close();
      await server.close();
      await fs.chmod(folder, 0o755);
    }
  });

  it.skipIf(runsAsRoot)('the local API sends the sentence and the step to a caller holding the token', async () => {
    const { folder, lexicon } = await lockedFolder();
    const server = createHttpServer({ port: 0, globalPath: lexicon, quiet: true, log: () => {} });
    const info = await server.start();
    try {
      await fs.chmod(folder, 0o555);
      const res = await fetch(`${info.url}/add`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ canonical: 'Ashlr.AI', aliases: ['Ashler'] }),
      });
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: string; nextStep?: string };
      expect(body.error).toMatch(/^internal error: could not open .*lexicon\.yaml\.lock: permission denied \(EACCES\)$/);
      expect(body.nextStep).toContain(lockFolderFix(folder));
    } finally {
      await fs.chmod(folder, 0o755);
      await server.stop();
    }
  });
});

describe('CLI refusal of an untrusted project write', () => {
  it('prints the trust command on stderr, not only under --json', () => {
    const err: string[] = [];
    const out: string[] = [];
    const io = { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s) } as IO;
    const code = fail(io, new ProjectTrustError('/repo/.lexicon.yaml', 'untrusted'), false);
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err[0]).toContain('/repo/.lexicon.yaml is untrusted');
    expect(err[1]).toBe(`lexicon: ${PROJECT_TRUST_NEXT_STEP}\n`);
    expect(PROJECT_TRUST_NEXT_STEP).toContain('lexicon trust');
    expect(PROJECT_TRUST_NEXT_STEP).toContain('without --project');
  });
});
