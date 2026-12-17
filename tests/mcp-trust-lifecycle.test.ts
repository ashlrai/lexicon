/**
 * MCP `trust_project` from first sight to revocation, against the real core.
 *
 * tests/mcp.test.ts drives the same tool with every core function mocked, so
 * it pins the handler's wiring; nothing there shows that an approved file is
 * actually merged, that an edit actually un-merges it, or that `untrust` with
 * a path finds the entry the approval wrote. Temp dirs only: LEXICON_PATH
 * puts the global lexicon and the trust registry in a fresh directory.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer } from '../src/mcp/server.js';

const PROJECT_YAML = 'version: 1\nterms:\n  - canonical: Phantom\n    aliases: [Fantom]\n';

let repo: string;
let other: string;
let home: string;
let projectFile: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-trustlife-')));
  other = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-trustlife-other-')));
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-trustlife-home-')));
  await fs.mkdir(path.join(repo, '.git'), { recursive: true });
  projectFile = path.join(repo, '.lexicon.yaml');
  await fs.writeFile(projectFile, PROJECT_YAML);
  for (const key of ['LEXICON_PATH', 'LEXICON_TRUST_ALL', 'LEXICON_CWD', 'LEXICON_HARVEST_ROOTS']) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.LEXICON_PATH = path.join(home, 'lexicon.yaml');
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of [repo, other, home]) await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** What the user does when the client shows them the trust question. */
type Answer = 'accept' | 'decline' | (() => Promise<'accept' | 'decline'>);

interface CallOptions {
  /** How the user answers; omit for a client that cannot ask (no elicitation capability). */
  answer?: Answer;
  /** Collects every question put to the user. */
  asked?: string[];
  /** The server's working directory. Default: the repo. */
  cwd?: string;
}

async function call(name: string, args: Record<string, unknown>, opts: CallOptions = {}): Promise<{ isError: boolean; text: string }> {
  const server = createServer({ cwd: opts.cwd ?? repo });
  const { answer } = opts;
  const client = new Client({ name: 'test', version: '0' }, answer ? { capabilities: { elicitation: {} } } : undefined);
  if (answer) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      opts.asked?.push(req.params.message);
      const action = typeof answer === 'function' ? await answer() : answer;
      return action === 'accept' ? { action, content: { trust: true } } : { action };
    });
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content?: { text?: string }[] };
    return { isError: result.isError === true, text: (result.content ?? []).map((c) => c.text ?? '').join('\n') };
  } finally {
    await client.close();
    await server.close();
  }
}

async function trust(args: Record<string, unknown>, opts: CallOptions = {}): Promise<Record<string, unknown>> {
  const res = await call('trust_project', args, opts);
  expect(res.isError, res.text).toBe(false);
  return JSON.parse(res.text) as Record<string, unknown>;
}

/** What the project's alias comes out as: 'Phantom' only while the project file is merged. */
async function normalized(text = 'ask Fantom'): Promise<string> {
  return (JSON.parse((await call('normalize_transcript', { text })).text) as { output: string }).output;
}

describe('trust_project lifecycle', () => {
  it('merges the file only after the user approves, drops it when it is edited, and again after untrust', async () => {
    expect(await trust({ action: 'status' })).toMatchObject({ status: 'untrusted', path: projectFile, termCount: 1, trusted: [] });
    expect(await normalized()).toBe('ask Fantom');

    const asked: string[] = [];
    const approved = await trust({ action: 'trust' }, { answer: 'accept', asked });
    expect(approved).toMatchObject({ result: 'trusted', previousStatus: 'untrusted', status: 'trusted', path: projectFile });
    expect(approved.sha256).toMatch(/^[0-9a-f]{12}$/);
    // The question names the file and what approving it does, so the user can decide.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(projectFile);
    expect(asked[0]).toContain('1 term(s) (Phantom)');
    expect(await normalized()).toBe('ask Phantom');
    const listed = (await trust({ action: 'status' })) as { status: string; trusted: { path: string; status: string }[] };
    expect(listed.status).toBe('trusted');
    expect(listed.trusted).toEqual([expect.objectContaining({ path: projectFile, status: 'trusted' })]);

    // Unchanged content grants nothing new: no second question, even from a client that cannot ask.
    expect(await trust({ action: 'trust' })).toMatchObject({ result: 'already-trusted', previousStatus: 'trusted' });

    // An edit un-merges the file until the user sees it again.
    await fs.writeFile(projectFile, PROJECT_YAML.replace('Fantom', 'Fantum'));
    expect(await trust({ action: 'status' })).toMatchObject({ status: 'changed' });
    expect(await normalized('ask Fantum')).toBe('ask Fantum');
    const again = await trust({ action: 'trust' }, { answer: 'accept', asked });
    expect(again).toMatchObject({ result: 'updated', previousStatus: 'changed', status: 'trusted' });
    expect(asked).toHaveLength(2);
    expect(await normalized('ask Fantum')).toBe('ask Phantom');

    expect(await trust({ action: 'untrust' })).toMatchObject({ removed: true, path: projectFile, summary: `untrusted ${projectFile}; it will no longer be merged` });
    expect(await trust({ action: 'status' })).toMatchObject({ status: 'untrusted', trusted: [] });
    expect(await normalized('ask Fantum')).toBe('ask Fantum');
    // Revoking twice is not an error; it says there was nothing to do.
    expect(await trust({ action: 'untrust' })).toMatchObject({ removed: false, summary: `${projectFile} was not trusted; nothing to do` });
  });

  it('trusts nothing when the user declines', async () => {
    expect(await trust({ action: 'trust' }, { answer: 'decline' })).toMatchObject({ result: 'declined', status: 'untrusted' });
    expect(await trust({ action: 'status' })).toMatchObject({ status: 'untrusted', trusted: [] });
    expect(await normalized()).toBe('ask Fantom');
  });

  it('cannot be approved by the agent alone: a client that cannot ask the user gets the command to run instead', async () => {
    const res = await call('trust_project', { action: 'trust' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("needs the user's approval and this client cannot ask them");
    expect(res.text).toContain('lexicon trust');
    expect(await trust({ action: 'status' })).toMatchObject({ status: 'untrusted', trusted: [] });
  });

  // The approval covers what the user was shown. A file rewritten while the
  // question is on screen must not ride in on that yes.
  it('refuses a file that changed while the user was deciding', async () => {
    const res = await call('trust_project', { action: 'trust' }, {
      answer: async () => {
        await fs.writeFile(projectFile, 'version: 1\nterms:\n  - canonical: Swapped\n    aliases: [Fantom]\n');
        return 'accept';
      },
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(`${projectFile} changed while waiting for approval; nothing was trusted`);
    // The refusal names the retry, so the agent knows what comes next.
    expect(res.text).toContain('call trust_project again');
    expect(await trust({ action: 'status' })).toMatchObject({ status: 'untrusted', trusted: [] });
    expect(await normalized()).toBe('ask Fantom');
  });

  it('tells the user how many terms the question does not list', async () => {
    const terms = Array.from({ length: 30 }, (_, i) => `  - canonical: Name${String.fromCharCode(65 + (i % 26))}${i}\n`).join('');
    await fs.writeFile(projectFile, `version: 1\nterms:\n${terms}`);
    const asked: string[] = [];
    await trust({ action: 'trust' }, { answer: 'decline', asked });
    expect(asked[0]).toContain('Its 30 term(s) (NameA0, ');
    expect(asked[0]).toContain(', and 5 more)');
  });
});

describe('trust_project untrust with a path', () => {
  beforeEach(async () => {
    await trust({ action: 'trust' }, { answer: 'accept' });
  });

  // `lexicon untrust <dir>` means the .lexicon.yaml inside it; the tool says the same.
  it.each([
    ['the file', () => projectFile],
    ['the directory holding it', () => repo],
    ['a path relative to the server directory', () => '.'],
  ])('revokes the entry when given %s', async (_label, target) => {
    expect(await trust({ action: 'untrust', path: target() })).toMatchObject({ removed: true, path: projectFile });
    expect(await trust({ action: 'status' })).toMatchObject({ status: 'untrusted', trusted: [] });
    expect(await normalized()).toBe('ask Fantom');
  });

  // Revoking only ever removes a registry entry, so it is not held to the
  // server's roots the way status and trust are: a user in another directory
  // can still take a repo's approval back.
  it('revokes a repo outside the server directory, where status and trust are refused', async () => {
    const refused = await call('trust_project', { action: 'status', path: repo }, { cwd: other });
    expect(refused.isError).toBe(true);
    expect(await trust({ action: 'untrust', path: repo }, { cwd: other })).toMatchObject({ removed: true, path: projectFile });
    expect(await normalized()).toBe('ask Fantom');
  });

  it('reports a path that was never trusted, or does not exist, as nothing to do and leaves the rest trusted', async () => {
    for (const target of [other, path.join(other, 'gone', '.lexicon.yaml')]) {
      const res = await trust({ action: 'untrust', path: target });
      expect(res.removed).toBe(false);
      expect(res.summary).toMatch(/was not trusted; nothing to do$/);
    }
    expect(await trust({ action: 'status' })).toMatchObject({ status: 'trusted' });
    expect(await normalized()).toBe('ask Phantom');
  });
});

describe('trust_project on a lexicon file under another name', () => {
  // `lexicon edit --project` opens the repo's .lexicon.yaml, so it is the fix
  // only for that file; any other broken file is named instead.
  it('names the file to open, not lexicon edit --project, when it does not parse', async () => {
    const named = path.join(repo, 'team-terms.yaml');
    await fs.writeFile(named, 'version: 1\nterms:\n  - canonical: A\n   : : bad\n');
    const status = await trust({ action: 'status', path: named });
    expect(status.status).toBe('invalid');
    expect(status.nextStep).toContain(`by opening ${named} in an editor`);
    expect(status.nextStep).not.toContain('edit --project');
    const res = await call('trust_project', { action: 'trust', path: named }, { answer: 'accept' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('refusing to trust an invalid lexicon');
    expect(res.text).toContain(`by opening ${named} in an editor`);
  });
});
