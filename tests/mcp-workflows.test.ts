/**
 * MCP tools driven end to end against the real core and real files in temp
 * dirs: the arguments an agent actually sends, not mocked core calls.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer } from '../src/mcp/server.js';
import { runAdd, runList } from '../src/cli/commands.js';
import { trustProject } from '../src/core/trust.js';
import { addTerm } from '../src/core/store.js';
import { conflictNote } from '../src/core/learn.js';
import { pathForModel } from '../src/core/schema.js';
import { shellWord } from '../src/mcp/shared.js';
import { makeIO } from './helpers.js';

let repo: string;
let home: string;
const savedTopEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-mcpflow-')));
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-mcpflow-home-')));
  await fs.mkdir(path.join(repo, '.git'), { recursive: true });
  for (const key of ['LEXICON_PATH', 'LEXICON_TRUST_ALL', 'LEXICON_CWD']) {
    savedTopEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.LEXICON_PATH = path.join(home, 'lexicon.yaml');
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedTopEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  await fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

interface ToolResult {
  isError?: boolean;
  content?: { type: string; text?: string }[];
}

async function call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const server = createServer({ cwd: repo });
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const result = (await client.callTool({ name, arguments: args })) as ToolResult;
    return { isError: result.isError === true, text: (result.content ?? []).map((c) => c.text ?? '').join('\n') };
  } finally {
    await client.close();
    await server.close();
  }
}

/** The tool list an agent reads, from a server on the temp repo. */
async function listTools() {
  const server = createServer({ cwd: repo });
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
    await server.close();
  }
}

/**
 * The repo's .lexicon.yaml, created empty and trusted as `lexicon trust`
 * would: an MCP write into a trusted file keeps it trusted, so the tests
 * below that need project terms merged start from here.
 */
async function trustedProjectFile(): Promise<string> {
  const file = path.join(repo, '.lexicon.yaml');
  await fs.writeFile(file, 'version: 1\nterms: []\n');
  await trustProject(file);
  return file;
}

describe('trust_project with a directory path', () => {
  it('reads the .lexicon.yaml inside the directory, as `lexicon trust <dir>` does', async () => {
    await fs.writeFile(path.join(repo, '.lexicon.yaml'), 'version: 1\nterms:\n  - canonical: Kubectl\n    aliases: [cube control]\n');
    const status = await call('trust_project', { action: 'status', path: repo });
    expect(status.isError).toBe(false);
    const payload = JSON.parse(status.text) as { status: string; path: string; termCount: number };
    expect(payload.status).toBe('untrusted');
    expect(payload.path).toBe(path.join(repo, '.lexicon.yaml'));
    expect(payload.termCount).toBe(1);
    expect(status.text).not.toContain('EISDIR');
  });

  // Catches: 'trust' on a missing file answered only "file does not exist:
  // <path>", with nothing the agent could do next.
  it("'trust' on a missing file names the next step: status, an existing path or init --project", async () => {
    for (const target of [path.join(repo, 'nope.yaml'), repo]) {
      const res = await call('trust_project', { action: 'trust', path: target });
      expect(res.isError, target).toBe(true);
      expect(res.text).toContain('file does not exist:');
      expect(res.text).toContain("Call trust_project with action 'status' and no path");
      expect(res.text).toContain('the repo directory holding it');
      expect(res.text).toContain('`lexicon init --project` (or `npx @ashlr/lexicon init --project`)');
    }
  });
});

describe('trust_project with a path that does not exist', () => {
  // Catches: with the file's directory missing too, the error named that
  // parent directory, not the path the agent passed (harvest_repo names it).
  it('names the path given, not its parent directory', async () => {
    for (const action of ['status', 'trust'] as const) {
      const res = await call('trust_project', { action, path: 'no-such-dir/.lexicon.yaml' });
      expect(res.isError, action).toBe(true);
      expect(res.text, action).toContain(`"no-such-dir/.lexicon.yaml" does not exist (resolved from ${repo}); nothing was read.`);
      expect(res.text, action).toContain('Check the path');
      expect(res.text, action).not.toContain(`"${path.join(repo, 'no-such-dir')}"`);
    }
    // A missing file in a directory that exists is still 'missing' for status.
    const status = await call('trust_project', { action: 'status', path: 'nope.yaml' });
    expect(status.isError).toBe(false);
    expect((JSON.parse(status.text) as { status: string }).status).toBe('missing');
  });
});

describe('remove_term', () => {
  // Catches: a miss is isError:false while `lexicon remove` exits 1, and the
  // description did not say so, so an agent took a quiet miss for success.
  it('states in its description that a miss is not an error, unlike the CLI', async () => {
    const server = createServer({ cwd: repo });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tool = (await client.listTools()).tools.find((t) => t.name === 'remove_term');
      expect(tool?.description).toContain('A term that is not found is not an error (isError stays false, unlike the CLI remove command, which exits 1): check `removed`.');
      expect(tool?.description).toContain('otherwise the `note` points at list_terms');
    } finally {
      await client.close();
      await server.close();
    }
    const miss = await call('remove_term', { canonical: 'Nowhere' });
    expect(miss.isError).toBe(false);
    expect(JSON.parse(miss.text)).toMatchObject({ removed: false, note: expect.stringContaining('list_terms') });
  });

  // Catches: remove_term reported the canonical as the agent typed it ("yod"), not the term the file held ("Yod").
  it('reports the stored spelling of the canonical it removed', async () => {
    expect((await call('add_term', { canonical: 'Yod', aliases: ['yodd'] })).isError).toBe(false);
    const hit = await call('remove_term', { canonical: 'yod' });
    expect(JSON.parse(hit.text)).toMatchObject({ canonical: 'Yod', removed: true });
  });

  it('tells the agent where a term lives when the requested scope does not hold it', async () => {
    await trustedProjectFile();
    const added = await call('add_term', { canonical: 'Kubectl', aliases: ['cube control'], scope: 'project' });
    expect(added.isError).toBe(false);

    const miss = await call('remove_term', { canonical: 'kubectl', scope: 'global' });
    expect(miss.isError).toBe(false);
    const payload = JSON.parse(miss.text) as { removed: boolean; foundIn?: string; note?: string };
    expect(payload.removed).toBe(false);
    expect(payload.foundIn).toBe('project');
    expect(payload.note).toMatch(/scope "project"/);

    const hit = await call('remove_term', { canonical: 'kubectl', scope: 'project' });
    expect(JSON.parse(hit.text)).toMatchObject({ removed: true });

    const gone = JSON.parse((await call('remove_term', { canonical: 'kubectl' })).text) as { removed: boolean; foundIn?: string; note?: string };
    expect(gone.removed).toBe(false);
    expect(gone.foundIn).toBeUndefined();
    expect(gone.note).toMatch(/list_terms/);
  });

  // Catches: with `alias` and a scope whose file lacks the term (or the
  // alias), the error was the bare "no term ... in the project lexicon"; the
  // call without `alias` names the other file in `foundIn`, this one gave the
  // agent no next step.
  it('with `alias` and the wrong scope, the error names the file whose copy holds the alias and the scope to pass', async () => {
    await trustedProjectFile();
    await call('add_term', { canonical: 'Kubectl', aliases: ['cube control', 'kube cuddle'] });

    const wrong = await call('remove_term', { canonical: 'kubectl', alias: 'cube control', scope: 'project' });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toBe(
      `no term "kubectl" in the project lexicon. It is an alias of "kubectl" in the global lexicon (${path.join(home, 'lexicon.yaml')}); ` +
        'call remove_term again with scope "global", or without scope to remove it from every file whose copy has it.',
    );

    // The project copy exists but lacks the alias: the same hint.
    await call('add_term', { canonical: 'Kubectl', aliases: ['cube cuddle'], scope: 'project' });
    const lacking = await call('remove_term', { canonical: 'kubectl', alias: 'kube cuddle', scope: 'project' });
    expect(lacking.isError).toBe(true);
    expect(lacking.text).toMatch(/^"kube cuddle" is not an alias of "kubectl" in the project lexicon\. It is an alias of "kubectl" in the global lexicon/);
    expect(lacking.text).toMatch(/scope "global"/);

    // An alias no file has keeps the plain error, plus the next step.
    const nowhere = await call('remove_term', { canonical: 'kubectl', alias: 'nope', scope: 'global' });
    expect(nowhere.isError).toBe(true);
    expect(nowhere.text).toBe(
      '"nope" is not an alias of "kubectl" in the global lexicon\n' +
        'Next step: lexicon list --query "kubectl" shows its aliases; pass one of those, or remove the whole term: lexicon remove "kubectl"',
    );

    const ok = JSON.parse((await call('remove_term', { canonical: 'kubectl', alias: 'cube control', scope: 'global' })).text) as Record<string, unknown>;
    expect(ok).toMatchObject({ removed: true, aliases: ['kube cuddle'] });
  });

  // Catches: without `scope` only the project copy went, and the result said nothing about the global copy.
  it('names the copy left in the other lexicon file when the term is in both', async () => {
    await trustedProjectFile();
    await call('add_term', { canonical: 'Kubectl', aliases: ['cube control'] });
    await call('add_term', { canonical: 'Kubectl', aliases: ['cube cuddle'], scope: 'project' });

    const first = JSON.parse((await call('remove_term', { canonical: 'kubectl' })).text) as {
      removed: boolean;
      path?: string;
      stillIn?: { scope: string; path: string }[];
      note?: string;
    };
    expect(first.removed).toBe(true);
    expect(first.path).toBe(path.join(repo, '.lexicon.yaml'));
    expect(first.stillIn).toEqual([{ scope: 'global', path: path.join(home, 'lexicon.yaml') }]);
    expect(first.note).toMatch(/still in the global lexicon/);
    expect(first.note).toMatch(/scope "global"/);

    const second = JSON.parse((await call('remove_term', { canonical: 'kubectl', scope: 'global' })).text) as Record<string, unknown>;
    expect(second).toEqual({ canonical: 'Kubectl', removed: true, path: path.join(home, 'lexicon.yaml') });
    const listed = JSON.parse((await call('list_terms', { query: 'kubectl' })).text) as { terms: unknown[] };
    expect(listed.terms).toEqual([]);
  });

  // Catches: scope "global" removed the global copy with plain `removed: true` while the untrusted project copy waited to win once trusted.
  it('names a copy in the untrusted project lexicon by path, and never edits that file', async () => {
    await call('add_term', { canonical: 'Kubectl', aliases: ['cube control'] });
    const projectFile = path.join(repo, '.lexicon.yaml');
    const text = 'version: 1\nterms:\n  - canonical: Kubectl\n    aliases: [cube cuddle]\n';
    await fs.writeFile(projectFile, text);

    const result = JSON.parse((await call('remove_term', { canonical: 'kubectl', scope: 'global' })).text) as Record<string, unknown>;
    expect(result).toMatchObject({
      canonical: 'Kubectl',
      removed: true,
      path: path.join(home, 'lexicon.yaml'),
      untrustedProject: { path: projectFile, trust: 'untrusted' },
    });
    expect(result).not.toHaveProperty('stillIn');
    expect(result.note).toMatch(/not trusted/);
    expect(result.note).toMatch(/lexicon trust/);
    expect(JSON.stringify(result)).not.toContain('cube cuddle');
    expect(await fs.readFile(projectFile, 'utf8')).toBe(text);
  });

  // Catches: the bare trust error left the agent no way to remove the global copy it could reach.
  it('a refused untrusted project copy says scope "global" removes the global one', async () => {
    await call('add_term', { canonical: 'Kubectl', aliases: ['cube control'] });
    await fs.writeFile(path.join(repo, '.lexicon.yaml'), 'version: 1\nterms:\n  - canonical: Kubectl\n    aliases: [cube cuddle]\n');
    const refused = await call('remove_term', { canonical: 'Kubectl' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/untrusted/);
    expect(refused.text).toMatch(/scope "global"/);
  });

  // Catches: removing an alias from the global copy reported plain success while the untrusted project copy kept that alias.
  it('with `alias`, names an untrusted project copy that holds the alias; without scope the refusal points at scope "global"', async () => {
    await call('add_term', { canonical: 'Kubectl', aliases: ['cube control', 'cube cuddle'] });
    const projectFile = path.join(repo, '.lexicon.yaml');
    const text = 'version: 1\nterms:\n  - canonical: Kubectl\n    aliases: [cube cuddle, secret spelling]\n';
    await fs.writeFile(projectFile, text);

    const refused = await call('remove_term', { canonical: 'kubectl', alias: 'cube cuddle' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/untrusted/);
    expect(refused.text).toMatch(/alias and scope "global"/);

    const result = JSON.parse((await call('remove_term', { canonical: 'kubectl', alias: 'cube cuddle', scope: 'global' })).text) as Record<string, unknown>;
    expect(result).toMatchObject({
      canonical: 'Kubectl',
      alias: 'cube cuddle',
      removed: true,
      aliases: ['cube control'],
      untrustedProject: { path: projectFile, trust: 'untrusted' },
    });
    expect(result.note).toMatch(/lexicon trust/);
    expect(JSON.stringify(result)).not.toContain('secret spelling');
    expect(await fs.readFile(projectFile, 'utf8')).toBe(text);

    // An alias the project copy does not hold is not reported.
    const plain = JSON.parse((await call('remove_term', { canonical: 'kubectl', alias: 'cube control', scope: 'global' })).text) as Record<string, unknown>;
    expect(plain).not.toHaveProperty('untrustedProject');
  });

  it('removes a single alias with `alias`, and errors on an unknown term or alias', async () => {
    await call('add_term', { canonical: 'Hetzner', aliases: ['Hetsner', 'Het zner'] });
    const removed = await call('remove_term', { canonical: 'hetzner', alias: 'het zner' });
    expect(removed.isError).toBe(false);
    expect(JSON.parse(removed.text)).toMatchObject({
      canonical: 'Hetzner',
      alias: 'het zner',
      removed: true,
      aliases: ['Hetsner'],
      paths: [path.join(home, 'lexicon.yaml')],
    });
    const listed = JSON.parse((await call('list_terms', { query: 'hetzner' })).text) as { terms: { aliases: string[] }[] };
    expect(listed.terms[0]?.aliases).toEqual(['Hetsner']);

    const unknownAlias = await call('remove_term', { canonical: 'Hetzner', alias: 'Hetznr' });
    expect(unknownAlias.isError).toBe(true);
    expect(unknownAlias.text).toMatch(/"Hetznr" is not an alias of "Hetzner"/);
    const unknownTerm = await call('remove_term', { canonical: 'Nope', alias: 'x' });
    expect(unknownTerm.isError).toBe(true);
    expect(unknownTerm.text).toMatch(/no term "Nope"/);
  });
});

// Catches: the description said it returns ranked { canonical, confidence,
// aliases } candidates, while the result is { heard, suggestions } with at
// most three of them, so an agent looked for an array that is not there.
// Catches: add_term's aliases, never, phonetic and notes arguments named no
// cap, so an agent learned the 80, 64 and 200 limits only from a refusal.
describe('add_term argument descriptions', () => {
  it('state the caps the write enforces', async () => {
    const props = (await listTools()).find((t) => t.name === 'add_term')?.inputSchema.properties as Record<string, { description?: string }>;
    expect(props.aliases?.description).toContain('each at most 80 characters; a term holds at most 64');
    expect(props.never?.description).toContain('each at most 80 characters, at most 64 per term');
    expect(props.phonetic?.description).toContain('one line, at most 200 characters');
    expect(props.notes?.description).toContain('one line, at most 200 characters');
    // And the write refuses past them, as described.
    const many = await call('add_term', { canonical: 'Foo', aliases: Array.from({ length: 65 }, (_, i) => `foo${i}`) });
    expect(many.isError).toBe(true);
    expect(many.text).toContain('at most 64 aliases per term');
    const notes = await call('add_term', { canonical: 'Foo', notes: 'x'.repeat(201) });
    expect(notes.text).toContain('notes: must be at most 200 characters');
  });
});

describe('add_term notes at the documented limit', () => {
  it('accepts exactly 200 characters and keeps them whole', async () => {
    const notes = 'n'.repeat(200);
    const added = await call('add_term', { canonical: 'Foo', notes });
    expect(added.isError).toBeFalsy();
    expect(JSON.stringify(JSON.parse((await call('list_terms', {})).text))).toContain(notes);
  });
});

describe('add_term phonetic at the documented limit', () => {
  it('accepts exactly 200 characters and keeps them whole', async () => {
    const phonetic = 'p'.repeat(200);
    const added = await call('add_term', { canonical: 'Foo', phonetic });
    expect(added.isError).toBeFalsy();
    expect(JSON.stringify(JSON.parse((await call('list_terms', {})).text))).toContain(phonetic);
  });

  it('refuses 201 characters naming the field, and writes nothing', async () => {
    const res = await call('add_term', { canonical: 'Overphon', phonetic: 'p'.repeat(201) });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('phonetic: must be at most 200 characters');
    expect((await call('list_terms', {})).text).not.toContain('Overphon');
  });
});

describe('suggest_canonical result shape', () => {
  it('is { heard, suggestions } with at most 3, as the description says', async () => {
    for (const canonical of ['Ashlr.AI', 'Ashley', 'Asher', 'Ashlar Labs', 'Ashland']) await call('add_term', { canonical, aliases: [] });
    const payload = JSON.parse((await call('suggest_canonical', { heard: 'Ashler' })).text) as { heard: string; suggestions: { canonical: string; confidence: number }[] };
    expect(payload.heard).toBe('Ashler');
    expect(payload.suggestions.length).toBeGreaterThan(0);
    expect(payload.suggestions.length).toBeLessThanOrEqual(3);
    const tool = (await listTools()).find((t) => t.name === 'suggest_canonical');
    expect(tool?.description).toContain('It returns { heard, suggestions }: `suggestions` holds at most 3 candidates');
  });
});

describe('suggest_canonical with an untrusted project lexicon', () => {
  // Catches: no suggestions read as "not in the lexicon" while the name sat in the skipped project file.
  it('reports the skipped project file by path, never its terms', async () => {
    await fs.writeFile(path.join(repo, '.lexicon.yaml'), 'version: 1\nterms:\n  - canonical: Kubectl\n    aliases: [cube control]\n');
    const payload = JSON.parse((await call('suggest_canonical', { heard: 'cube control' })).text) as {
      suggestions: unknown[];
      skippedProject?: string;
      projectTrust?: string;
    };
    expect(payload.suggestions).toEqual([]);
    expect(payload.skippedProject).toBe(pathForModel(path.join(repo, '.lexicon.yaml')));
    expect(payload.projectTrust).toBe('untrusted');
    expect(JSON.stringify(payload)).not.toContain('Kubectl');
  });

  it('carries no skippedProject key when there is no project file', async () => {
    const payload = JSON.parse((await call('suggest_canonical', { heard: 'cube control' })).text) as Record<string, unknown>;
    expect(payload).not.toHaveProperty('skippedProject');
  });
});

describe('add_term with an alias another term holds', () => {
  // Reported plain success while the next transcript still went to the other term.
  it('reports the other term and the remove_term call that lets the new alias win', async () => {
    await call('add_term', { canonical: 'Verse', aliases: ['Versel'] });
    const payload = JSON.parse((await call('add_term', { canonical: 'Vercel', aliases: ['versel', 'vercell'] })).text) as {
      conflicts?: unknown[];
      note?: string;
    };
    expect(payload.conflicts).toEqual([{ canonical: 'Verse', scope: 'global', as: 'alias', spelling: 'Versel' }]);
    expect(payload.note).toContain('call remove_term with canonical "Verse", alias "Versel", scope "global"');
  });

  it('adds nothing when no other term holds the aliases', async () => {
    const payload = JSON.parse((await call('add_term', { canonical: 'Vercel', aliases: ['versel'] })).text) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['created', 'path', 'term']);
  });
});

describe('add_term errors', () => {
  it('do not leak the internal function name', async () => {
    const res = await call('add_term', { canonical: '   ' });
    expect(res.isError).toBe(true);
    // Refused by the schema now (nonBlank), before the handler runs.
    expect(res.text).toContain('must not be blank at canonical');
    expect(res.text).not.toMatch(/addTerm|validateTerm/);
  });

  // Catches: `never: [" "]` answered success and wrote a blank never word.
  it('refuse a blank never word, naming it, and write nothing', async () => {
    await call('add_term', { canonical: 'SaaS', aliases: ['sass'] });
    const before = await fs.readFile(process.env.LEXICON_PATH as string, 'utf8');
    const res = await call('add_term', { canonical: 'SaaS', never: [' '] });
    expect(res.isError).toBe(true);
    expect(res.text).toBe(
      'term not added: never[0] (" ") is blank. Nothing was written; drop that entry or give the word and try again.\n' +
        'Next step: leave the empty never word out and run it again, e.g. lexicon add "Ashlr.AI" --never ashlar',
    );
    expect(await fs.readFile(process.env.LEXICON_PATH as string, 'utf8')).toBe(before);
  });

  // Catches: U+FFFE, U+FFFF and an unpaired surrogate were written (the schema let them through).
  it('refuse U+FFFE, U+FFFF and an unpaired surrogate, naming the term, and write nothing', async () => {
    await call('add_term', { canonical: 'SaaS', aliases: ['sass'] });
    const before = await fs.readFile(process.env.LEXICON_PATH as string, 'utf8');
    const res = await call('add_term', { canonical: 'SaaS', aliases: ['sa\uFFFEss'] });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^term not added: aliases\[0\] \(.*\): must not contain U\+FFFE \(U\+FFFE, U\+FFFF and unpaired surrogates fit no file format\) in term "SaaS"\. Nothing was written/);
    const learn = await call('learn_correction', { heard: 'sa\uD800s', meant: 'SaaS' });
    expect(learn.isError).toBe(true);
    expect(learn.text).toMatch(/must not contain U\+D800/);
    expect(await fs.readFile(process.env.LEXICON_PATH as string, 'utf8')).toBe(before);
  });

  // Catches: `aliases: ["  "]` was dropped silently and the call answered success.
  it('refuse a blank alias, naming it, and write nothing', async () => {
    await call('add_term', { canonical: 'SaaS', aliases: ['sass'] });
    const before = await fs.readFile(process.env.LEXICON_PATH as string, 'utf8');
    const res = await call('add_term', { canonical: 'SaaS', aliases: ['  '] });
    expect(res.isError).toBe(true);
    expect(res.text).toBe(
      'term not added: aliases[0] ("  ") is blank. Nothing was written; drop that entry or give the word and try again.\n' +
        'Next step: leave the empty alias out and run it again, e.g. lexicon add "Ashlr.AI" Ashler Ashlar',
    );
    expect(await fs.readFile(process.env.LEXICON_PATH as string, 'utf8')).toBe(before);
  });

  it('name the field that is over the schema cap, not an index into the lexicon file', async () => {
    // Two terms already in the file, so a file-level error would say terms[2].
    await call('add_term', { canonical: 'One', aliases: [] });
    await call('add_term', { canonical: 'Two', aliases: [] });
    const before = await fs.readFile(process.env.LEXICON_PATH as string, 'utf8');
    const long = 'b'.repeat(81);
    const alias = await call('add_term', { canonical: 'Zed', aliases: ['zedd', long] });
    expect(alias.isError).toBe(true);
    expect(alias.text).toBe(
      'term not added: aliases[1] ("bbbbbbbbbbbbbbbbbbbbbbbb..."): must be at most 80 characters. Nothing was written; fix that field and try again.\n' +
        'Next step: change the field named above and run it again (lexicon add --help shows what each field takes; over MCP, call the tool again with the corrected value)',
    );
    const canonical = await call('add_term', { canonical: 'c'.repeat(81), notes: 'two\nlines' });
    expect(canonical.isError).toBe(true);
    expect(canonical.text).toContain('canonical: must be at most 80 characters; notes: must not contain control characters or newlines');
    expect(canonical.text).toContain('fix those fields');
    for (const res of [alias, canonical]) {
      expect(res.text).not.toContain('terms[');
      expect(res.text).not.toContain('Refusing to write lexicon');
    }
    expect(await fs.readFile(process.env.LEXICON_PATH as string, 'utf8')).toBe(before);
  });
});

// Catches: the description said a `changed: false` result means the text was
// already correct, but with dryRun `changed` is false even when `replacements`
// lists corrections, so an agent following it dropped them.
describe('normalize_transcript with dryRun', () => {
  it('says changed is false with replacements listed, as the result has it', async () => {
    await call('add_term', { canonical: 'Ashlr.AI', aliases: ['Ashler'] });
    const payload = JSON.parse((await call('normalize_transcript', { text: 'ask Ashler', dryRun: true })).text) as { output: string; changed: boolean; replacements: unknown[] };
    expect(payload).toMatchObject({ output: 'ask Ashler', changed: false });
    expect(payload.replacements).toHaveLength(1);
    const tool = (await listTools()).find((t) => t.name === 'normalize_transcript');
    expect(tool?.description).toContain('`changed` is false even when `replacements` lists corrections');
    expect((tool?.inputSchema.properties as Record<string, { description?: string }>).dryRun?.description).toContain('`changed` is false even when `replacements` is not empty');
  });
});

describe('normalize_transcript with an untrusted project lexicon', () => {
  // An agent in a repo whose .lexicon.yaml is not trusted yet got an
  // unchanged transcript and no reason why; list_terms and lexicon://me say so.
  it('names the skipped file (path only) so the agent can tell the user', async () => {
    await fs.writeFile(path.join(repo, '.lexicon.yaml'), 'version: 1\nterms:\n  - canonical: Phantom\n    aliases: [Fantom]\n');
    const res = await call('normalize_transcript', { text: 'ask fantom' });
    expect(res.isError).toBe(false);
    const payload = JSON.parse(res.text) as { output: string; changed: boolean; skippedProject?: string; projectTrust?: string; note?: string };
    expect(payload.output).toBe('ask fantom');
    expect(payload.changed).toBe(false);
    expect(payload.skippedProject).toBe(pathForModel(path.join(repo, '.lexicon.yaml')));
    expect(payload.projectTrust).toBe('untrusted');
    expect(payload.note).toMatch(/lexicon trust/);
    expect(res.text).not.toContain('Fantom');
  });

  it('adds nothing when there is no project file', async () => {
    const payload = JSON.parse((await call('normalize_transcript', { text: 'ask fantom' })).text) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['changed', 'output', 'replacements', 'summary']);
  });
});

describe('undeclared arguments', () => {
  // The SDK's default object schema strips unknown keys, so `alias` (for
  // `aliases`) vanished and add_term went ahead and auto-suggested aliases
  // the agent never asked for.
  it('are refused by name instead of silently dropped', async () => {
    const res = await call('add_term', { canonical: 'Foo', alias: 'fu' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/Unrecognized key: "alias"/);
    const listed = JSON.parse((await call('list_terms', {})).text) as { terms: unknown[] };
    expect(listed.terms).toEqual([]);

    const typo = await call('normalize_transcript', { txt: 'ashler' });
    expect(typo.isError).toBe(true);
    expect(typo.text).toMatch(/Unrecognized key: "txt"/);
    const noArgsTool = await call('lexicon_stats', { verbose: true });
    expect(noArgsTool.isError).toBe(true);
  });

  it('are declared as not allowed in every tool schema', async () => {
    const server = createServer({ cwd: repo });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) expect([tool.name, tool.inputSchema.additionalProperties]).toEqual([tool.name, false]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('still accepts every declared argument', async () => {
    const res = await call('normalize_transcript', { text: 'hello', dryRun: true, minConfidence: 0.9 });
    expect(res.isError).toBe(false);
  });
});

// Catches: list_packs, add_pack, list_terms, suggest_canonical and
// trust_project descriptions told the model to relay `lexicon pack remove`,
// `lexicon pack update` or `lexicon trust`, which a plugin-only user has no
// binary for; every CLI command a description names comes with its npx form.
describe('tool descriptions that name a lexicon command', () => {
  it('also name the npx form of it', async () => {
    const server = createServer({ cwd: repo });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const missing: string[] = [];
      for (const tool of (await client.listTools()).tools) {
        const text = tool.description ?? '';
        for (const m of text.matchAll(/`lexicon ([a-z]+(?: [a-z]+)?)/g)) {
          const command = m[1].split(' ')[0];
          if (!text.includes(`npx @ashlr/lexicon ${command}`)) missing.push(`${tool.name}: lexicon ${m[1]}`);
        }
      }
      expect(missing).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('blank required strings', () => {
  // `.min(1)` let "  " through: remove_term answered "no term" as a success
  // and suggest_canonical searched for nothing.
  it('are refused for remove_term and suggest_canonical', async () => {
    const remove = await call('remove_term', { canonical: '   ' });
    expect(remove.isError).toBe(true);
    expect(remove.text).toMatch(/must not be blank at canonical/);
    const alias = await call('remove_term', { canonical: 'Foo', alias: ' ' });
    expect(alias.isError).toBe(true);
    expect(alias.text).toMatch(/must not be blank at alias/);
    const suggest = await call('suggest_canonical', { heard: '\t ' });
    expect(suggest.isError).toBe(true);
    expect(suggest.text).toMatch(/must not be blank at heard/);
  });

  // Catches: learn_correction's heard and meant were `.min(1)`, so "  " passed
  // the schema and the refusal came from the handler, not naming the argument.
  it('are refused for learn_correction heard and meant at the schema, naming the argument', async () => {
    for (const [args, field] of [
      [{ heard: '   ', meant: 'Ashlr.AI' }, 'heard'],
      [{ heard: 'Ashler', meant: '\t ' }, 'meant'],
    ] as const) {
      const res = await call('learn_correction', args);
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(new RegExp(`must not be blank at ${field}`));
    }
    await expect(fs.stat(path.join(home, 'lexicon.yaml'))).rejects.toThrow();
  });

  // Catches: add_pack's name was a plain string, so "" and "  " passed the
  // schema and the handler answered "unknown pack" without naming the argument.
  it('are refused for add_pack name at the schema, naming the argument', async () => {
    for (const name of ['', '  ']) {
      const res = await call('add_pack', { name });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/at name/);
      expect(res.text).not.toContain('unknown pack');
    }
    await expect(fs.stat(path.join(home, 'lexicon.yaml'))).rejects.toThrow();
  });

  // import_dictionary with blank content answered a success with 0 terms, so an
  // agent that lost the file's text on the way reported an import that read nothing.
  it('are refused for import_dictionary content and path', async () => {
    for (const content of ['', '  \n\t']) {
      const res = await call('import_dictionary', { content });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/at content/);
    }
    const res = await call('import_dictionary', { path: ' ' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/must not be blank at path/);
  });

  // Catches: content was capped at 8 MB of characters, not bytes, so 4.5M
  // two-byte characters passed the schema and the refusal came later from
  // the import as "stdin is ... bytes", naming the wrong input.
  it('refuses import_dictionary content over 8 MB of UTF-8 at the schema, naming content', async () => {
    const content = '\u00e9'.repeat(4.5 * 1024 * 1024);
    expect(content.length).toBeLessThan(8 * 1024 * 1024);
    const res = await call('import_dictionary', { content, dryRun: true });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/at content/);
    expect(res.text).toMatch(/8388608 bytes/);
    expect(res.text).not.toContain('stdin');
  });

  // Catches: the tool parses `lexicon import --json`, whose success now leads with the CLI's `ok: true`; the tool result keeps its shape.
  it('import_dictionary returns the import report without the CLI ok key', async () => {
    const res = await call('import_dictionary', { content: 'word,replacement\nhead sner,Hetzner\n', dryRun: true });
    expect(res.isError).toBe(false);
    const report = JSON.parse(res.text) as Record<string, unknown>;
    expect(report).not.toHaveProperty('ok');
    expect(report).toHaveProperty('terms');
  });
});

describe('lexicon_stats and voice-context with an untrusted project lexicon', () => {
  // Both left the repo's terms out with no word why, while list_terms,
  // normalize_transcript and lexicon://me named the skipped file.
  it('name the skipped file, path only', async () => {
    await fs.writeFile(path.join(repo, '.lexicon.yaml'), 'version: 1\nterms:\n  - canonical: Phantom\n    aliases: [Fantom]\n');
    const stats = await call('lexicon_stats', {});
    const payload = JSON.parse(stats.text) as { termCount: number; skippedProject?: string; note?: string };
    expect(payload.termCount).toBe(0);
    expect(payload.skippedProject).toBe(pathForModel(path.join(repo, '.lexicon.yaml')));
    expect(payload.note).toMatch(/lexicon trust/);
    expect(stats.text).not.toContain('Fantom');

    const server = createServer({ cwd: repo });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const prompt = await client.getPrompt({ name: 'voice-context' });
      const text = prompt.messages.map((m) => (m.content.type === 'text' ? m.content.text : '')).join('\n');
      expect(text).toContain(`untrusted project lexicon at ${pathForModel(path.join(repo, '.lexicon.yaml'))} that was not loaded`);
      expect(text).not.toContain('Fantom');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('add nothing when there is no project file', async () => {
    const payload = JSON.parse((await call('lexicon_stats', {})).text) as Record<string, unknown>;
    expect(payload).not.toHaveProperty('skippedProject');
    // Catches: an empty lexicon answered zeros with no word on what adds terms.
    expect(payload.note).toBe('The lexicon has no terms yet, so nothing is corrected or counted; setup_lexicon or add_term adds some.');
    await call('add_term', { canonical: 'Zork', aliases: ['zorc'] });
    expect(JSON.parse((await call('lexicon_stats', {})).text)).not.toHaveProperty('note');
  });
});

describe('normalize_transcript limits', () => {
  async function callWith(opts: { normalizeBudgetMs?: number; normalizeMaxChars?: number }, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const server = createServer({ cwd: repo, ...opts });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const result = (await client.callTool({ name: 'normalize_transcript', arguments: args })) as ToolResult;
      expect(result.isError).not.toBe(true);
      return JSON.parse((result.content ?? []).map((c) => c.text ?? '').join('\n')) as Record<string, unknown>;
    } finally {
      await client.close();
      await server.close();
    }
  }

  beforeEach(async () => {
    await fs.writeFile(process.env.LEXICON_PATH as string, 'version: 1\nterms:\n  - canonical: Hetzner\n    aliases: [Hetsner]\n');
  });

  // A huge paste used to be matched in full on the server's one thread, with
  // no time budget, holding every other tool call for seconds.
  it('stops at the time budget and says the rest was not checked', async () => {
    const payload = await callWith({ normalizeBudgetMs: 0 }, { text: 'Hetsner then Hetsner' });
    expect(payload.output).toBe('Hetzner then Hetsner');
    expect(payload.incomplete).toMatchObject({ reasons: ['time'], totalChars: 20 });
    expect((payload.incomplete as { note: string }).note).toMatch(/0 ms/);
  });

  it('checks only the first maxChars and passes the rest through unchanged', async () => {
    const text = 'Hetsner one two three Hetsner';
    const payload = await callWith({ normalizeMaxChars: 20 }, { text });
    // Cut back to the last space, so "three" is not matched as a fragment.
    expect(payload.output).toBe('Hetzner one two three Hetsner');
    expect(payload.changed).toBe(true);
    expect(payload.incomplete).toMatchObject({ reasons: ['length'], checkedChars: 16, totalChars: text.length });
    expect((payload.incomplete as { note: string }).note).toMatch(/first 16 of 29 characters/);
  });

  it('adds no incomplete field when both limits hold', async () => {
    const payload = await callWith({}, { text: 'ask Hetsner' });
    expect(payload.output).toBe('ask Hetzner');
    expect(payload.incomplete).toBeUndefined();
  });

  // Catches: `text` had no maximum, so a pasted 50 MB file was taken whole
  // and echoed back in `output` although only 100000 characters were checked.
  it('refuses text over the input maximum without echoing it, and takes text at it', async () => {
    const { MCP_NORMALIZE_INPUT_MAX_CHARS, MCP_NORMALIZE_MAX_CHARS } = await import('../src/mcp/tools/terms.js');
    const over = `Hetsner ${'x'.repeat(MCP_NORMALIZE_INPUT_MAX_CHARS)}`;
    const res = await call('normalize_transcript', { text: over });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(`longer than ${MCP_NORMALIZE_INPUT_MAX_CHARS} characters, so nothing was checked`);
    expect(res.text).toContain(`pieces of at most ${MCP_NORMALIZE_MAX_CHARS} characters`);
    expect(res.text.length).toBeLessThan(5000);
    const at = `Hetsner ${'x'.repeat(MCP_NORMALIZE_INPUT_MAX_CHARS - 8)}`;
    const payload = await callWith({ normalizeBudgetMs: 60_000 }, { text: at });
    expect((payload.output as string).startsWith('Hetzner ')).toBe(true);
    expect(payload.incomplete).toMatchObject({ reasons: ['length'], totalChars: MCP_NORMALIZE_INPUT_MAX_CHARS });
  });

  it('applies the default length cap', async () => {
    const { MCP_NORMALIZE_MAX_CHARS } = await import('../src/mcp/tools/terms.js');
    const text = `Hetsner ${'word '.repeat(Math.ceil(MCP_NORMALIZE_MAX_CHARS / 5))}Hetsner`;
    const payload = await callWith({ normalizeBudgetMs: 60_000 }, { text });
    expect((payload.output as string).startsWith('Hetzner ')).toBe(true);
    expect((payload.output as string).endsWith(' Hetsner')).toBe(true);
    expect((payload.incomplete as { reasons: string[] }).reasons).toContain('length');
  });
});

describe('suggest_canonical length', () => {
  // Scoring is linear in the length of `heard` for every alias: a pasted
  // paragraph took seconds (100k characters, 4.5 s against 2000 terms).
  it('refuses a `heard` longer than a correction can be, before scoring it', async () => {
    await fs.writeFile(process.env.LEXICON_PATH as string, 'version: 1\nterms:\n  - canonical: Hetzner\n    aliases: [Hetsner]\n');
    const long = await call('suggest_canonical', { heard: 'the hetsner box is down again '.repeat(400) });
    expect(long.isError).toBe(true);
    expect(long.text).toMatch(/at most 60 characters/);
    expect(long.text).toMatch(/only the garbled word/);

    const ok = await call('suggest_canonical', { heard: '  hetsnr  ' });
    expect(ok.isError).toBe(false);
    expect(JSON.parse(ok.text)).toMatchObject({ suggestions: [{ canonical: 'Hetzner' }] });
  });
});

describe('apply_suggestion on a term in the project lexicon', () => {
  // Catches: with no `scope`, an 'alias' (or 'never') suggestion for a term
  // that lives in the project file was written to a new global copy of the
  // term. The project term wins the merge, so the alias never took effect;
  // the suggestion carries no scope, so the agent could not pass the right one.
  it('writes the alias where the term lives, so the next normalize uses it', async () => {
    await trustedProjectFile();
    const added = await call('add_term', { canonical: 'Kubernetes', aliases: ['cooper netties'], scope: 'project' });
    expect(added.isError).toBe(false);
    const projectPath = path.join(repo, '.lexicon.yaml');

    const applied = await call('apply_suggestion', { suggestion: { kind: 'alias', canonical: 'Kubernetes', alias: 'kuber nettys' } });
    expect(applied.isError).toBe(false);
    expect(JSON.parse(applied.text)).toMatchObject({ path: projectPath, created: false });

    const never = await call('apply_suggestion', { suggestion: { kind: 'never', canonical: 'kubernetes', alias: 'cubes' } });
    expect(JSON.parse(never.text)).toMatchObject({ path: projectPath, created: false });

    const normalized = JSON.parse((await call('normalize_transcript', { text: 'deploy to kuber nettys' })).text) as { output: string };
    expect(normalized.output).toBe('deploy to Kubernetes');
    await expect(fs.stat(process.env.LEXICON_PATH as string)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('apply_suggestion without an alias', () => {
  // Catches: the error read `a "alias" suggestion needs an alias`.
  it('says what is missing in a sentence that reads', async () => {
    expect((await call('add_term', { canonical: 'Kubernetes', aliases: ['cooper netties'] })).isError).toBe(false);
    const alias = await call('apply_suggestion', { suggestion: { kind: 'alias', canonical: 'Kubernetes' } });
    expect(alias.isError).toBe(true);
    expect(alias.text).toContain('an "alias" suggestion needs an alias');
    expect(alias.text).not.toContain('a "alias"');
    // The missing field is named and the retry spelled out, not just refused.
    expect(alias.text).toContain('Call apply_suggestion again with `alias` set');
    expect(alias.text).toContain('nothing was written');
    const never = await call('apply_suggestion', { suggestion: { kind: 'never', canonical: 'Kubernetes' } });
    expect(never.isError).toBe(true);
    expect(never.text).toContain('a "never" suggestion needs an alias');
    expect(never.text).toContain('Call apply_suggestion again with `alias` set');
    const phonetic = await call('apply_suggestion', { suggestion: { kind: 'phonetic', canonical: 'Kubernetes' } });
    expect(phonetic.isError).toBe(true);
    expect(phonetic.text).toContain('Call apply_suggestion again with `phonetic` set');
  });
});

describe('apply_suggestion for a suggestion from another repo', () => {
  // Catches: suggest_terms with `cwd` named the other repo's .lexicon.yaml in
  // each suggestion's `path`, but apply_suggestion wrote this server's own
  // project file, so the agent told the user one file and edited another.
  it('refuses a project suggestion whose path is not this server project file, and writes nothing', async () => {
    const own = await trustedProjectFile();
    await call('add_term', { canonical: 'Kubernetes', aliases: ['cooper netties'], scope: 'project' });
    const ownBefore = await fs.readFile(own, 'utf8');
    const other = path.join(home, 'other-repo', '.lexicon.yaml');
    for (const suggestion of [
      { kind: 'alias', canonical: 'Kubernetes', alias: 'kuber nettys', scope: 'project', path: other },
      { kind: 'stale', canonical: 'Kubernetes', scope: 'project', path: other },
    ]) {
      const res = await call('apply_suggestion', { suggestion });
      expect(res.isError, res.text).toBe(true);
      expect(res.text).toContain(other);
      expect(res.text).toContain(own);
      expect(res.text).toContain('nothing was written');
    }
    expect(await fs.readFile(own, 'utf8')).toBe(ownBefore);

    // Its own path, or none, is applied as before.
    const ok = await call('apply_suggestion', { suggestion: { kind: 'alias', canonical: 'Kubernetes', alias: 'kuber nettys', scope: 'project', path: own } });
    expect(ok.isError, ok.text).toBe(false);
    expect(JSON.parse(ok.text)).toMatchObject({ path: own });
  });
});

describe('apply_suggestion stale on a term in both lexicon files', () => {
  // Catches: removeTerm stops at the first file that holds the term, so a
  // stale term with a project copy and a global copy lost only the project
  // copy, and the result said "removed" while the global one kept firing.
  it('removes the copy it targets and names the other one', async () => {
    await trustedProjectFile();
    expect((await call('add_term', { canonical: 'Kubernetes', aliases: ['cooper netties'], scope: 'project' })).isError).toBe(false);
    expect((await call('add_term', { canonical: 'Kubernetes', aliases: ['cube netties'], scope: 'global' })).isError).toBe(false);
    const projectPath = path.join(repo, '.lexicon.yaml');
    const globalPath = process.env.LEXICON_PATH as string;

    const first = JSON.parse((await call('apply_suggestion', { suggestion: { kind: 'stale', canonical: 'Kubernetes', scope: 'project', path: projectPath } })).text) as {
      removed: boolean;
      path?: string;
      stillIn?: { scope: string; path: string }[];
      summary: string;
    };
    expect(first).toMatchObject({ removed: true, path: projectPath, stillIn: [{ scope: 'global', path: globalPath }] });
    expect(first.summary).toContain(globalPath);
    expect(first.summary).toMatch(/scope "global"/);

    const second = JSON.parse((await call('apply_suggestion', { suggestion: { kind: 'stale', canonical: 'Kubernetes' }, scope: 'global' })).text) as Record<string, unknown>;
    expect(second).toMatchObject({ removed: true, path: globalPath });
    expect(second.stillIn).toBeUndefined();
    const normalized = JSON.parse((await call('normalize_transcript', { text: 'deploy to cube netties' })).text) as { output: string };
    expect(normalized.output).toBe('deploy to cube netties');
  });
});

describe('list_terms with nothing to return', () => {
  // Catches: an empty result carried no word on why, where `lexicon list`
  // says the lexicon has no terms or that the filter matched none.
  it('says the lexicon has no terms, or that the filter matched none of them', async () => {
    const none = JSON.parse((await call('list_terms', { category: 'person' })).text) as { terms: unknown[]; note?: string };
    expect(none.terms).toEqual([]);
    expect(none.note).toBe('The lexicon has no terms yet; add_term or setup_lexicon adds some.');
    await call('add_term', { canonical: 'Zork', aliases: ['zorc'] });
    const miss = JSON.parse((await call('list_terms', { category: 'person', query: 'nope' })).text) as { note?: string };
    expect(miss.note).toBe('No term matches the category and query given; the lexicon has 1 term in all, which list_terms without them returns.');
    const hit = JSON.parse((await call('list_terms', { query: 'zorc' })).text) as Record<string, unknown>;
    expect(hit).not.toHaveProperty('note');
  });
});

describe('learn_correction given only one spelling', () => {
  // Catches: learn_correction with heard and no meant answered only zod's
  // `expected string, received undefined`, where `lexicon learn Ashler` says
  // that one spelling was given and names the missing half.
  it('says only one spelling was given, as lexicon learn does, and writes nothing', async () => {
    for (const [args, missing] of [
      [{ heard: 'Ashler' }, 'meant'],
      [{ meant: 'Ashlr.AI' }, 'heard'],
    ] as const) {
      const res = await call('learn_correction', args);
      expect(res.isError).toBe(true);
      expect(res.text).toContain(`${missing} is missing: only one spelling was given`);
      expect(res.text).toContain('so nothing was learned');
    }
    await expect(fs.stat(path.join(home, 'lexicon.yaml'))).rejects.toThrow();
  });
});

describe('learn_correction when another term already claims `heard`', () => {
  // Catches: "it's Vercel not Versel" while Versel is an alias of Verse.
  // The alias was added to Vercel and reported saved, but the next transcript
  // still came out as "Verse", and nothing told the agent why or what to do.
  it('reports the other term and how to drop the alias from it', async () => {
    await call('add_term', { canonical: 'Verse', aliases: ['Versel'] });
    const res = await call('learn_correction', { heard: 'versel', meant: 'Vercel' });
    expect(res.isError).toBe(false);
    const payload = JSON.parse(res.text) as { aliasAdded: boolean; conflict?: { canonical: string; scope: string; as: string }; summary: string };
    expect(payload.aliasAdded).toBe(true);
    expect(payload.conflict).toEqual({ canonical: 'Verse', scope: 'global', as: 'alias', spelling: 'Versel' });
    expect(payload.summary).toMatch(/also an alias of "Verse"/);
    expect(payload.summary).toMatch(/remove_term with canonical "Verse", alias "Versel"/);

    // Following the note makes the correction take effect.
    await call('remove_term', { canonical: 'Verse', alias: 'Versel' });
    const normalized = JSON.parse((await call('normalize_transcript', { text: 'deploy to versel' })).text) as { output: string };
    expect(normalized.output).toBe('deploy to Vercel');
  });

  it('escapes a quote in the remove_term arguments it names', async () => {
    await call('add_term', { canonical: 'The "Verse" Co', aliases: ['Ver"sel'] });
    const payload = JSON.parse((await call('learn_correction', { heard: 'ver"sel', meant: 'Vercel' })).text) as { summary: string };
    expect(payload.summary).toContain('remove_term with canonical "The \\"Verse\\" Co", alias "Ver\\"sel", scope "global"');
  });

  // Catches: heard the canonical and meant one of its aliases ("it's Ashlr
  // not ashlr.ai") said the canonical spelling was already in place.
  it('says a correction runs the other way round from the lexicon, and how to flip it', async () => {
    await call('add_term', { canonical: 'Ashlr.AI', aliases: ['Ashlr'] });
    const payload = JSON.parse((await call('learn_correction', { heard: 'ashlr.ai', meant: 'Ashlr' })).text) as { reversed?: boolean; aliasAdded: boolean; summary: string };
    expect(payload).toMatchObject({ reversed: true, aliasAdded: false, created: false });
    expect(payload.summary).toMatch(/^"Ashlr" is an alias of "Ashlr.AI", so it is already corrected to "Ashlr.AI", the other way round/);
    expect(payload.summary).toContain('call remove_term with canonical "Ashlr.AI"');
    expect(payload.summary).not.toContain('already the canonical spelling');
  });

  it('names a term whose canonical is the heard spelling, which no alias can override', async () => {
    await call('add_term', { canonical: 'Verse', aliases: ['vurse'] });
    const payload = JSON.parse((await call('learn_correction', { heard: 'Verse', meant: 'Vercel' })).text) as { conflict?: { canonical: string; as: string }; summary: string };
    expect(payload.conflict).toMatchObject({ canonical: 'Verse', as: 'canonical' });
    expect(payload.summary).toMatch(/"Verse" is its own term/);
  });

  // Catches: learn_correction phrasing the conflict in its own words, so it
  // drifted from the note add_term, `learn --json` and POST /learn give.
  it('words the conflict with the shared conflictNote, as add_term does', async () => {
    await call('add_term', { canonical: 'Verse', aliases: ['Versel'] });
    const alias = JSON.parse((await call('learn_correction', { heard: 'versel', meant: 'Vercel' })).text) as { conflict: Parameters<typeof conflictNote>[0][number]; summary: string };
    expect(alias.summary).toBe(`"versel" -> "Vercel" saved. ${conflictNote([alias.conflict], 'mcp')}`);
    const own = JSON.parse((await call('learn_correction', { heard: 'Verse', meant: 'Vercell' })).text) as { conflict: Parameters<typeof conflictNote>[0][number]; summary: string };
    expect(own.summary).toBe(`"Verse" -> "Vercell" saved. ${conflictNote([own.conflict], 'mcp')}`);
    expect(own.summary).toBe(
      '"Verse" -> "Vercell" saved. "Verse" is its own term (global), so it may still be kept as written; ' +
        'if the user never means it as its own term, call remove_term with canonical "Verse", scope "global".',
    );
  });

  it('adds no conflict when nothing else claims it', async () => {
    const payload = JSON.parse((await call('learn_correction', { heard: 'Versel', meant: 'Vercel' })).text) as Record<string, unknown>;
    expect(payload.conflict).toBeUndefined();
  });
});

describe('tool and resource descriptions agree with what the code does', () => {
  async function listed(): Promise<{ tools: { name: string; description?: string }[]; resources: { uri: string; description?: string }[]; instructions: string }> {
    const server = createServer({ cwd: repo });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      return {
        tools: (await client.listTools()).tools,
        resources: (await client.listResources()).resources,
        instructions: client.getInstructions() ?? '',
      };
    } finally {
      await client.close();
      await server.close();
    }
  }

  // Catches: "a pack is sixty-odd terms" while the shipped packs hold 14 to 82.
  it('add_pack and the server instructions state no pack size the packs do not have', async () => {
    const { tools, instructions } = await listed();
    const addPack = tools.find((t) => t.name === 'add_pack')?.description ?? '';
    for (const text of [addPack, instructions]) expect(text).not.toMatch(/sixty/i);
    expect(addPack).toMatch(/list_packs[^.]*`terms`/);
    const sizes = JSON.parse((await call('list_packs', {})).text) as { packs: { terms: number }[] };
    expect(new Set(sizes.packs.map((p) => p.terms)).size).toBeGreaterThan(1);
  });

  // Catches: lexicon://json promised "global + project" but leaves an untrusted project file out.
  it('lexicon://json says an untrusted project lexicon is left out, and it is', async () => {
    await fs.writeFile(path.join(repo, '.lexicon.yaml'), 'version: 1\nterms:\n  - canonical: Kubectl\n    aliases: [cube control]\n');
    const { resources } = await listed();
    expect(resources.find((r) => r.uri === 'lexicon://json')?.description).toMatch(/untrusted/);
    const server = createServer({ cwd: repo });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const read = await client.readResource({ uri: 'lexicon://json' });
      const text = (read.contents[0] as { text: string }).text;
      expect(text).not.toContain('Kubectl');
      // Additive keys naming the skipped file (path only); the lexicon keys are unchanged.
      const parsed = JSON.parse(text) as { version: number; terms: unknown[]; skippedProject?: string; projectTrust?: string; note?: string };
      expect(parsed.terms).toEqual([]);
      expect(parsed.version).toBe(1);
      expect(parsed.skippedProject).toBe(pathForModel(path.join(repo, '.lexicon.yaml')));
      expect(parsed.projectTrust).toBe('untrusted');
      expect(parsed.note).toMatch(/lexicon trust/);
      // Catches: with the global file empty too, the note named the skipped
      // file only, so `terms: []` read as a loaded lexicon with nothing to
      // correct, while lexicon://me and voice-context say there are no terms.
      expect(parsed.note).toContain('the lexicon has no terms yet, so there are no spellings to apply');
      const me = ((await client.readResource({ uri: 'lexicon://me' })).contents[0] as { text: string }).text;
      expect(me).toContain('no terms yet');
      expect(me).toContain('lexicon trust');
      await addTerm({ canonical: 'Ashlr.AI', aliases: ['Ashler'] }, { cwd: repo, scope: 'global' });
      const withTerms = JSON.parse(((await client.readResource({ uri: 'lexicon://json' })).contents[0] as { text: string }).text) as { note?: string };
      expect(withTerms.note).toMatch(/lexicon trust/);
      expect(withTerms.note).not.toContain('no terms yet');
      await fs.rm(path.join(repo, '.lexicon.yaml'));
      const plain = JSON.parse(((await client.readResource({ uri: 'lexicon://json' })).contents[0] as { text: string }).text) as Record<string, unknown>;
      expect(plain).not.toHaveProperty('skippedProject');
      expect(plain).not.toHaveProperty('projectTrust');
    } finally {
      await client.close();
      await server.close();
    }
  });

  // Catches: lexicon://json on a lexicon with no terms was a bare `{ version, terms: [] }`,
  // while lexicon://me says the lexicon is empty and how to set it up.
  it('lexicon://json adds the empty-lexicon note when there are no terms, and stays valid JSON', async () => {
    const server = createServer({ cwd: repo });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const read = async (): Promise<Record<string, unknown>> =>
        JSON.parse(((await client.readResource({ uri: 'lexicon://json' })).contents[0] as { text: string }).text) as Record<string, unknown>;
      const empty = await read();
      expect(empty.terms).toEqual([]);
      expect(empty.version).toBe(1);
      expect(empty.note).toMatch(/^the lexicon has no terms yet, so there are no spellings to apply/);
      expect(empty.note).toContain('setup_lexicon');
      expect(empty).not.toHaveProperty('skippedProject');
      await addTerm({ canonical: 'Ashlr.AI', aliases: ['Ashler'] }, { cwd: repo });
      const full = await read();
      expect(full).not.toHaveProperty('note');
      expect((full.terms as { canonical: string }[]).map((t) => t.canonical)).toEqual(['Ashlr.AI']);
    } finally {
      await client.close();
      await server.close();
    }
  });

  // Catches: "adds `heard` as an alias of `meant`" while a new term also gets
  // generated misspellings, and a case-only correction recases the term instead.
  it('learn_correction names the generated aliases and the case-only recase', async () => {
    const { tools } = await listed();
    const description = tools.find((t) => t.name === 'learn_correction')?.description ?? '';
    const learned = JSON.parse((await call('learn_correction', { heard: 'open klaw', meant: 'OpenClaw' })).text) as { term: { aliases: string[] } };
    expect(learned.term.aliases.length).toBeGreaterThan(1);
    expect(description).toMatch(/generated/);
    const recased = JSON.parse((await call('learn_correction', { heard: 'OpenClaw', meant: 'Openclaw' })).text) as { term: { canonical: string } };
    expect(recased.term.canonical).toBe('Openclaw');
    expect(description).toMatch(/case-only/);
  });

  // Catches: suggest_terms' limit (default 20) and export_lexicon's limit and
  // categories (omitted: everything) did not say what leaving them out does.
  it('limit and categories descriptions state the default', async () => {
    const { tools } = await listed();
    const props = (name: string): Record<string, { description?: string }> =>
      (tools.find((t) => t.name === name) as { inputSchema?: { properties?: Record<string, { description?: string }> } } | undefined)?.inputSchema?.properties ?? {};
    expect(props('suggest_terms').limit?.description).toContain('(default 20,');
    expect(props('export_lexicon').limit?.description).toContain('Omitted: every term.');
    expect(props('export_lexicon').categories?.description).toContain('Omitted: every category.');
  });

  // Catches: remove_term's canonical had no description at all.
  it('remove_term canonical and learn_correction heard/meant describe themselves and say blank is refused', async () => {
    const { tools } = await listed();
    const props = (name: string): Record<string, { description?: string }> =>
      (tools.find((t) => t.name === name) as { inputSchema?: { properties?: Record<string, { description?: string }> } } | undefined)?.inputSchema?.properties ?? {};
    expect(props('remove_term').canonical?.description).toMatch(/^The canonical spelling of the term to remove/);
    for (const d of [props('remove_term').canonical?.description, props('learn_correction').heard?.description, props('learn_correction').meant?.description]) {
      expect(d).toContain('must not be blank');
    }
  });

  // Catches: the 60-character cap on heard and meant was in no schema
  // description, and a whole phrase passed as heard got only the cap back.
  it('learn_correction states the length cap and says to pass only the name when it is exceeded', async () => {
    const { tools } = await listed();
    const props = (tools.find((t) => t.name === 'learn_correction') as { inputSchema?: { properties?: Record<string, { description?: string }> } } | undefined)?.inputSchema?.properties ?? {};
    expect(props.heard?.description).toContain('at most 60 characters');
    expect(props.meant?.description).toContain('at most 60 characters');
    const long = await call('learn_correction', { heard: 'so I was saying that we should deploy the thing to Hetsner tomorrow', meant: 'Hetzner' });
    expect(long.isError).toBe(true);
    expect(long.text).toContain('heard must be at most 60 characters; nothing was written. Pass only the misspelled name as heard');
    await expect(fs.access(path.join(home, 'lexicon.yaml'))).rejects.toThrow();
  });

  it('marks the proposed learn preview as pending for MCP while documenting the existing CLI preview', async () => {
    const contract = await fs.readFile(new URL('../docs/CONTRACT.md', import.meta.url), 'utf8');
    const proposal = contract.match(/^- \*\*Pending proposal: learn dry run on MCP and HTTP\.\*\*.*$/m)?.[0] ?? '';
    expect(proposal).toContain('without persistent changes to lexicons, trust records or caches');
    expect(proposal).toContain('a separate operation against the then-current state');
    expect(proposal).toContain('not yet an argument of MCP `learn_correction` or `POST /learn`');
    expect(proposal).toContain('`lexicon learn --dry-run` already provides a CLI preview');
    const tool = (await listTools()).find((t) => t.name === 'learn_correction');
    expect(tool).toBeDefined();
    expect(tool?.inputSchema.properties).not.toHaveProperty('dryRun');
  });

  // Catches: docs/MCP.md's learn_correction row described a project-scope
  // `dryRun` the tool does not take (it is import_dictionary's). Every name
  // a row lists as an argument, and every other tool's argument name a row's
  // Returns column puts in backticks, must be in that tool's live schema.
  it('docs/MCP.md tool rows name only arguments in the live tools/list schema', async () => {
    const { tools } = await listed();
    const params = new Map(
      tools.map((t) => [t.name, Object.keys((t as { inputSchema?: { properties?: Record<string, unknown> } }).inputSchema?.properties ?? {})]),
    );
    const anyArg = new Set([...params.values()].flat());
    // Also names of result or term fields (a suggestion's `path`, an `alias` or `never` suggestion).
    const RESULT_FIELDS = new Set(['path', 'alias', 'never']);
    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const section = /^## Tools\n([\s\S]*?)(?=^## )/m.exec(await fs.readFile(path.join(root, 'docs', 'MCP.md'), 'utf8'))?.[1] ?? '';
    const rows = [...section.matchAll(/^\| `([a-z_]+)` \| (.*?) \| (.*) \|$/gm)];
    expect(rows.map((r) => r[1]).sort()).toEqual([...params.keys()].sort());
    for (const [, tool, args, returns] of rows) {
      const own = new Set(params.get(tool) ?? []);
      // Argument column: backticked names outside parentheses (those hold enum values or notes).
      const listedArgs = [...args.replace(/\([^)]*\)/g, '').matchAll(/`([A-Za-z]+)\??`/g)].map((m) => m[1]);
      expect(listedArgs.filter((a) => !own.has(a)), `${tool} arguments`).toEqual([]);
      expect([...own].filter((a) => !listedArgs.includes(a)), `${tool} arguments missing from the row`).toEqual([]);
      // "`harvest_repo`'s `path`" and "`suggest_terms` with `cwd`" name another tool's argument on purpose.
      const mentioned = [...returns.replace(/`[a-z_]+`(?:'s| with) `[A-Za-z]+`/g, '').matchAll(/`([A-Za-z]+)(?:\?|: [^`]*)?`/g)]
        .map((m) => m[1])
        .filter((a) => !RESULT_FIELDS.has(a));
      expect(mentioned.filter((a) => anyArg.has(a) && !own.has(a)), `${tool} returns`).toEqual([]);
    }
  });

  // Catches: add_term `canonical` and add_pack `name` stated no bound, though
  // the file schema caps a canonical at 80 characters and a pack name is
  // PACK_NAME_RE (64) or an <author>/<name> registry ref.
  it('add_term canonical and add_pack name state the bound that is enforced', async () => {
    const { tools } = await listed();
    const props = (name: string): Record<string, { description?: string }> =>
      (tools.find((t) => t.name === name) as { inputSchema?: { properties?: Record<string, { description?: string }> } } | undefined)?.inputSchema?.properties ?? {};
    expect(props('add_term').canonical?.description).toContain('At most 80 characters');
    expect(props('add_pack').name?.description).toContain('1 to 64 lowercase letters, digits and dashes');
    expect(props('add_pack').name?.description).toContain('the author 1 to 39');
    const long = await call('add_term', { canonical: 'K'.repeat(81), aliases: [] });
    expect(long.isError).toBe(true);
    expect(long.text).toContain('at most 80 characters');
    await expect(fs.access(path.join(home, 'lexicon.yaml'))).rejects.toThrow();
    expect((await call('add_term', { canonical: 'K'.repeat(80), aliases: [] })).isError).toBe(false);
    expect((await call('add_pack', { name: 'a'.repeat(65) })).isError).toBe(true);
  });
});

describe('list_packs with an untrusted project lexicon', () => {
  // Catches: a pack the skipped project file records read as plain `installed: false`.
  it('carries projectTrust, skippedProject and a note, path only', async () => {
    const projectFile = path.join(repo, '.lexicon.yaml');
    await fs.writeFile(projectFile, 'version: 1\nsettings:\n  packs: [developer]\nterms:\n  - canonical: Kubectl\n    aliases: [cube control]\n');
    const payload = JSON.parse((await call('list_packs', {})).text) as {
      packs: { name: string; installed: boolean }[];
      projectTrust?: string;
      skippedProject?: string;
      note?: string;
    };
    expect(payload.packs.find((p) => p.name === 'developer')?.installed).toBe(false);
    expect(payload.projectTrust).toBe('untrusted');
    expect(payload.skippedProject).toBe(pathForModel(projectFile));
    expect(payload.note).toMatch(/lexicon trust/);
    expect(payload.note).toMatch(/shows as not installed/);
    expect(JSON.stringify(payload)).not.toContain('Kubectl');
  });

  it('carries no skipped-project keys without a project file', async () => {
    const payload = JSON.parse((await call('list_packs', {})).text) as Record<string, unknown>;
    expect(payload).not.toHaveProperty('skippedProject');
    expect(payload).not.toHaveProperty('note');
  });
});

describe('lexicon list --full and MCP list_terms', () => {
  // Catches: `lexicon list --json` is a bare array, so a script had no counts, paths or skipped-project keys list_terms gives.
  it('--full prints the list_terms object; plain --json stays a bare array', async () => {
    await call('add_term', { canonical: 'Kubectl', aliases: ['cube control'] });
    await call('add_term', { canonical: 'Hetzner', aliases: ['het zner'] });
    await fs.writeFile(path.join(repo, '.lexicon.yaml'), 'version: 1\nterms:\n  - canonical: Secret\n    aliases: [secret]\n');
    const mcp = JSON.parse((await call('list_terms', { query: 'kube' })).text) as Record<string, unknown>;

    const full = makeIO();
    expect(await runList({ cwd: repo, query: 'kube', full: true }, full)).toBe(0);
    // The CLI leads with `ok: true` (a --json success); the rest is the list_terms object.
    const { ok, ...cli } = JSON.parse(full.out) as Record<string, unknown>;
    expect(ok).toBe(true);
    expect(Object.keys(JSON.parse(full.out) as object)[0]).toBe('ok');
    expect(Object.keys(cli).sort()).toEqual(Object.keys(mcp).sort());
    // The CLI prints the skipped file's path whole; MCP gives the model the
    // path through pathForModel (its last components), so on a deep temp dir
    // (macOS /private/var/folders/..., Windows AppData\Local\Temp) they differ.
    const { note: cliNote, skippedProject: cliSkipped, ...cliRest } = cli;
    const { note: mcpNote, skippedProject: mcpSkipped, ...mcpRest } = mcp;
    expect(cliRest).toEqual(mcpRest);
    expect(cliRest).toMatchObject({ counts: { matched: 1, total: 2, global: 2, project: 0 }, projectTrust: 'untrusted' });
    expect(cliSkipped).toBe(path.join(repo, '.lexicon.yaml'));
    expect(mcpSkipped).toBe(pathForModel(path.join(repo, '.lexicon.yaml')));
    expect(cliNote).toMatch(/lexicon trust/);
    expect(mcpNote).toMatch(/lexicon trust/);
    expect(full.out).not.toContain('Secret');

    const bare = makeIO();
    expect(await runList({ cwd: repo, query: 'kube', json: true }, bare)).toBe(0);
    expect(JSON.parse(bare.out)).toEqual(mcp.terms);
  });
});

describe('voice-context and lexicon://me', () => {
  async function read(): Promise<{ prompt: string; me: string }> {
    const server = createServer({ cwd: repo });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const prompt = await client.getPrompt({ name: 'voice-context' });
      const me = await client.readResource({ uri: 'lexicon://me' });
      return {
        prompt: prompt.messages.map((m) => (m.content.type === 'text' ? m.content.text : '')).join('\n'),
        me: me.contents.map((c) => ('text' in c ? String(c.text) : '')).join('\n'),
      };
    } finally {
      await client.close();
      await server.close();
    }
  }

  // Catches: an empty lexicon came back as an empty table under "Apply these canonical spellings".
  it('say the lexicon is empty instead of asking to apply an empty table', async () => {
    const { prompt, me } = await read();
    expect(prompt).toContain('the lexicon has no terms yet');
    expect(prompt).not.toContain('Apply these canonical spellings');
    expect(me).toContain('the lexicon has no terms yet');

    await fs.writeFile(path.join(home, 'lexicon.yaml'), 'version: 1\nterms:\n  - canonical: Ashlr.AI\n    aliases: [Ashler]\n');
    const filled = await read();
    expect(filled.prompt).toContain('Apply these canonical spellings');
    expect(filled.prompt).not.toContain('no terms yet');
    expect(filled.me).not.toContain('no terms yet');
  });

  // Catches: the skipped file's path went into raw markdown unsanitized, so a
  // bidi override in a cloned directory's name reached the conversation.
  it('sanitize the skipped project path', async () => {
    const nasty = path.join(repo, 'evil\u202ename');
    await fs.mkdir(path.join(nasty, '.git'), { recursive: true });
    await fs.writeFile(path.join(nasty, '.lexicon.yaml'), 'version: 1\nterms:\n  - canonical: Phantom\n    aliases: [Fantom]\n');
    const server = createServer({ cwd: nasty });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const prompt = await client.getPrompt({ name: 'voice-context' });
      const text = prompt.messages.map((m) => (m.content.type === 'text' ? m.content.text : '')).join('\n');
      const me = (await client.readResource({ uri: 'lexicon://me' })).contents.map((c) => ('text' in c ? String(c.text) : '')).join('\n');
      for (const t of [text, me]) {
        expect(t).toContain('evilname');
        expect(t).not.toContain('\u202e');
        expect(t).not.toContain('Fantom');
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  // Catches: lexicon://json and the tools' `skippedProject` carried the path
  // raw, so a bidi override or a long directory name chosen by whoever
  // published the repo reached the model as is (lexicon://me bounded it).
  it('lexicon://json and list_terms pass the skipped project path through pathForModel', async () => {
    const nasty = path.join(repo, 'a', 'b', `evil\u202ename${'x'.repeat(200)}`);
    await fs.mkdir(path.join(nasty, '.git'), { recursive: true });
    await fs.writeFile(path.join(nasty, '.lexicon.yaml'), 'version: 1\nterms:\n  - canonical: Phantom\n    aliases: [Fantom]\n');
    const server = createServer({ cwd: nasty });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const json = (await client.readResource({ uri: 'lexicon://json' })).contents.map((c) => ('text' in c ? String(c.text) : '')).join('\n');
      const tool = (await client.callTool({ name: 'list_terms', arguments: {} })) as ToolResult;
      const listed = (tool.content ?? []).map((c) => c.text ?? '').join('\n');
      const expected = pathForModel(path.join(nasty, '.lexicon.yaml'));
      for (const t of [json, listed]) {
        const payload = JSON.parse(t) as { skippedProject?: string };
        expect(payload.skippedProject).toBe(expected);
        expect(payload.skippedProject).not.toContain('\u202e');
        expect(t).not.toContain(nasty);
        expect(t).not.toContain('Fantom');
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('a lexicon file that does not parse', () => {
  // Catches: lexicon://me, lexicon://json and voice-context failed with the bare
  // parse error, so a model reading them had the file but not the fix.
  it('resources, prompts and tools name the file and the fix', async () => {
    const globalPath = process.env.LEXICON_PATH as string;
    await fs.writeFile(globalPath, 'version: 1\nterms: [\n', 'utf8');
    const server = createServer({ cwd: repo });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const failures: string[] = [];
      for (const uri of ['lexicon://me', 'lexicon://json']) {
        failures.push(await client.readResource({ uri }).then(() => 'resolved', (e: unknown) => (e as Error).message));
      }
      failures.push(await client.getPrompt({ name: 'voice-context' }).then(() => 'resolved', (e: unknown) => (e as Error).message));
      const tool = (await client.callTool({ name: 'list_terms', arguments: {} })) as ToolResult;
      expect(tool.isError).toBe(true);
      failures.push((tool.content ?? []).map((c) => c.text ?? '').join('\n'));
      for (const message of failures) {
        expect(message).toContain(`Failed to parse lexicon YAML at ${globalPath}`);
        // Catches: plugin-only users were told to run a `lexicon` they may not have installed.
        expect(message).toContain('by running `lexicon edit` (or `npx @ashlr/lexicon edit`), then check it with lexicon_doctor');
      }
      // The onboard prompt reads no lexicon and still works.
      expect((await client.getPrompt({ name: 'onboard' })).messages.length).toBe(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  // Catches: a lexicon that could not be read at all (LEXICON_PATH under a
  // regular file) reached the model as the bare store error, with no fix.
  it('a lexicon that cannot be read names the path and LEXICON_PATH, not lexicon edit', async () => {
    const saved = process.env.LEXICON_PATH;
    const blocker = path.join(repo, 'notes.txt');
    await fs.writeFile(blocker, 'not a directory\n', 'utf8');
    process.env.LEXICON_PATH = path.join(blocker, 'lexicon.yaml');
    const server = createServer({ cwd: repo });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const failures: string[] = [];
      failures.push(await client.readResource({ uri: 'lexicon://json' }).then(() => 'resolved', (e: unknown) => (e as Error).message));
      const tool = (await client.callTool({ name: 'list_terms', arguments: {} })) as ToolResult;
      expect(tool.isError).toBe(true);
      failures.push((tool.content ?? []).map((c) => c.text ?? '').join('\n'));
      for (const message of failures) {
        expect(message).toContain('Cannot read lexicon at');
        expect(message).toContain('Ask the user to make that path readable, or to point LEXICON_PATH');
        expect(message).toContain('then check it with lexicon_doctor');
        expect(message).not.toContain('lexicon edit');
      }
    } finally {
      if (saved === undefined) delete process.env.LEXICON_PATH;
      else process.env.LEXICON_PATH = saved;
      await client.close();
      await server.close();
    }
  });

  // Catches: a schema-invalid file with 5000 bad entries made every tool,
  // resource and prompt answer with a 359 KB error (lexicon_doctor 730 KB).
  it('a file with thousands of problems gives a bounded error that still names the file and the fix', async () => {
    const globalPath = process.env.LEXICON_PATH as string;
    await fs.writeFile(globalPath, 'version: 1\nterms:\n' + Array.from({ length: 5000 }, (_, i) => `  - canonical: T${i}\n    aliases: nope\n`).join(''), 'utf8');
    const server = createServer({ cwd: repo });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const textOf = (r: ToolResult): string => (r.content ?? []).map((c) => c.text ?? '').join('\n');
    try {
      const messages: string[] = [];
      for (const [name, args] of [['normalize_transcript', { text: 'ping ashler' }], ['learn_correction', { heard: 'ashler', meant: 'Ashlr.AI' }], ['add_term', { canonical: 'Zork', aliases: ['zorc'] }], ['list_terms', {}]] as const) {
        const r = (await client.callTool({ name, arguments: args })) as ToolResult;
        expect(r.isError, name).toBe(true);
        messages.push(textOf(r));
      }
      messages.push(await client.readResource({ uri: 'lexicon://me' }).then(() => 'resolved', (e: unknown) => (e as Error).message));
      messages.push(await client.getPrompt({ name: 'voice-context' }).then(() => 'resolved', (e: unknown) => (e as Error).message));
      for (const message of messages) {
        expect(message.length).toBeLessThan(3000);
        expect(message).toContain(`Invalid lexicon at ${globalPath}`);
        expect(message).toContain('more problems like these');
        expect(message).toContain('`lexicon edit`');
      }
      const doctor = textOf((await client.callTool({ name: 'lexicon_doctor', arguments: {} })) as ToolResult);
      expect(doctor.length).toBeLessThan(12_000);
      // The file is untouched.
      expect(await fs.readFile(globalPath, 'utf8')).toContain('T4999');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('names lexicon edit --project for a broken trusted project file', async () => {
    const projectPath = path.join(repo, '.lexicon.yaml');
    await fs.writeFile(projectPath, 'version: 1\nterms: [\n', 'utf8');
    const prev = process.env.LEXICON_TRUST_ALL;
    process.env.LEXICON_TRUST_ALL = '1';
    const server = createServer({ cwd: repo });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const message = await client.readResource({ uri: 'lexicon://me' }).then(() => 'resolved', (e: unknown) => (e as Error).message);
      expect(message).toContain(projectPath);
      expect(message).toContain('`lexicon edit --project` (or `npx @ashlr/lexicon edit --project`)');
    } finally {
      if (prev === undefined) delete process.env.LEXICON_TRUST_ALL;
      else process.env.LEXICON_TRUST_ALL = prev;
      await client.close();
      await server.close();
    }
  });
});

// Catches: a tool whose declared input schema disagrees with what the call
// accepts (a required argument the handler treats as optional, or a property
// typed one way and parsed another). Every tool in tools/list is probed with
// its required arguments missing and with each property given the wrong type;
// both must come back as an error that names the argument, never as a success.
describe('every tool rejects a missing required argument and a mistyped property', () => {
  interface PropSchema {
    type?: string | string[];
    enum?: unknown[];
  }
  /** A value of the wrong type for the property (or outside its enum). */
  const mistyped = (s: PropSchema): unknown => {
    if (s.enum) return '__not_a_member__';
    const t = Array.isArray(s.type) ? s.type[0] : s.type;
    return t === 'string' ? 12345 : t === 'boolean' || t === 'number' || t === 'integer' || t === 'array' || t === 'object' ? 'wrong type' : null;
  };
  /** A well-typed placeholder for a required property, so only the probed one is wrong. */
  const valid = (s: PropSchema): unknown => {
    if (s.enum) return s.enum[0];
    const t = Array.isArray(s.type) ? s.type[0] : s.type;
    return t === 'string' ? 'Zork' : t === 'object' ? { kind: 'alias', canonical: 'Zork', alias: 'zorc' } : t === 'array' ? [] : t === 'boolean' ? false : 1;
  };

  it('walks tools/list', async () => {
    const savedHome = process.env.HOME;
    const savedUserProfile = process.env.USERPROFILE;
    const savedXdg = process.env.XDG_CONFIG_HOME;
    // Nothing here should get past validation, but never let a probe touch the real home.
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.XDG_CONFIG_HOME = path.join(home, '.config');
    const server = createServer({ cwd: repo });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const textOf = (r: ToolResult): string => (r.content ?? []).map((c) => c.text ?? '').join('\n');
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBe(21);
      let probes = 0;
      for (const tool of tools) {
        const props = (tool.inputSchema.properties ?? {}) as Record<string, PropSchema>;
        const required = (tool.inputSchema.required ?? []) as string[];
        const base = Object.fromEntries(required.map((k) => [k, valid(props[k] ?? {})]));
        for (const name of required) {
          const rest = Object.fromEntries(Object.entries(base).filter(([k]) => k !== name));
          const r = (await client.callTool({ name: tool.name, arguments: rest })) as ToolResult;
          expect([tool.name, name, r.isError]).toEqual([tool.name, name, true]);
          expect(textOf(r), `${tool.name} without ${name}`).toContain(name);
          probes += 1;
        }
        for (const [name, schema] of Object.entries(props)) {
          const value = mistyped(schema);
          expect([tool.name, name, value]).not.toEqual([tool.name, name, null]);
          const r = (await client.callTool({ name: tool.name, arguments: { ...base, [name]: value } })) as ToolResult;
          expect([tool.name, name, r.isError]).toEqual([tool.name, name, true]);
          expect(textOf(r), `${tool.name} with ${name}=${JSON.stringify(value)}`).toMatch(new RegExp(`Input validation error[\\s\\S]*\\b${name}\\b`));
          probes += 1;
        }
      }
      expect(probes).toBeGreaterThan(40);
      // Nothing was written anywhere.
      await expect(fs.stat(path.join(home, 'lexicon.yaml'))).rejects.toThrow();
      await expect(fs.stat(path.join(repo, '.lexicon.yaml'))).rejects.toThrow();
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedUserProfile;
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;
      await client.close();
      await server.close();
    }
  });
});

describe('apply_suggestion with a scope that does not hold the term', () => {
  // Catches: an 'alias' or 'never' suggestion applied with an explicit scope
  // (or a suggestion scope from before the term moved) naming the file the
  // term is not in. addTerm created a copy of the term there holding only the
  // new word, reported as saved; a project copy wins the merge, so the global
  // term's never words and category stopped applying.
  it('refuses, writes nothing, and keeps the global term whole', async () => {
    const globalPath = process.env.LEXICON_PATH as string;
    const projectPath = path.join(repo, '.lexicon.yaml');
    await fs.writeFile(globalPath, 'version: 1\nterms:\n  - canonical: Vercel\n    aliases: [versel]\n    category: brand\n    never: [vessel]\n');
    const before = await fs.readFile(globalPath, 'utf8');

    for (const args of [
      { suggestion: { kind: 'alias', canonical: 'Vercel', alias: 'versal' }, scope: 'project' },
      { suggestion: { kind: 'never', canonical: 'Vercel', alias: 'parcel' }, scope: 'project' },
      { suggestion: { kind: 'alias', canonical: 'Vercel', alias: 'versal', scope: 'project', path: projectPath } },
    ]) {
      const res = await call('apply_suggestion', args);
      expect(res.isError).toBe(true);
      expect(res.text).toContain(`"Vercel" is in the global lexicon (${globalPath}), not the project one`);
      expect(res.text).toContain('nothing was written');
      expect(res.text).toContain('without scope');
    }
    await expect(fs.stat(projectPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(globalPath, 'utf8')).toBe(before);

    // Without a scope it goes where the term lives, and the term keeps its never word.
    const applied = await call('apply_suggestion', { suggestion: { kind: 'alias', canonical: 'Vercel', alias: 'versal' } });
    expect(JSON.parse(applied.text)).toMatchObject({ path: globalPath, created: false });
    const listed = JSON.parse((await call('list_terms', {})).text) as { terms: Array<{ canonical: string; never?: string[]; category?: string; aliases: string[] }> };
    expect(listed.terms.find((t) => t.canonical === 'Vercel')).toMatchObject({ category: 'brand', never: ['vessel'], aliases: ['versel', 'versal'] });
  });

  it('accepts a scope that holds a copy of the term', async () => {
    const globalPath = process.env.LEXICON_PATH as string;
    expect((await call('add_term', { canonical: 'Kubernetes', aliases: ['cooper netties'], scope: 'project' })).isError).toBe(false);
    expect((await call('add_term', { canonical: 'Kubernetes', aliases: ['cube netties'], scope: 'global' })).isError).toBe(false);
    const res = await call('apply_suggestion', { suggestion: { kind: 'alias', canonical: 'Kubernetes', alias: 'kuber nettys' }, scope: 'global' });
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.text)).toMatchObject({ path: globalPath, created: false });
  });
});

describe('project-scope writes from MCP never trust the project file', () => {
  const savedTrustAll = process.env.LEXICON_TRUST_ALL;
  beforeEach(() => {
    delete process.env.LEXICON_TRUST_ALL;
  });
  afterEach(() => {
    if (savedTrustAll === undefined) delete process.env.LEXICON_TRUST_ALL;
    else process.env.LEXICON_TRUST_ALL = savedTrustAll;
  });

  async function trustStatus(): Promise<string> {
    return (JSON.parse((await call('trust_project', { action: 'status' })).text) as { status: string }).status;
  }

  // Catches: add_term, learn_correction, apply_suggestion and import_dictionary
  // with scope: 'project' created the repo's .lexicon.yaml and registered it as
  // trusted, so a model decided what every later prompt in that repo is
  // rewritten with; trusting a project file is the user's call.
  it.each([
    ['add_term', { canonical: 'Kubectl', aliases: ['cube control'], scope: 'project' }],
    ['learn_correction', { heard: 'cube control', meant: 'Kubectl', scope: 'project' }],
    ['apply_suggestion', { suggestion: { kind: 'term', canonical: 'Kubectl', aliases: ['cube control'] }, scope: 'project' }],
    ['import_dictionary', { content: 'Kubectl: cube control\n', format: 'text', scope: 'project' }],
  ] as const)('%s writes a new project file untrusted and names the trust step', async (tool, args) => {
    const projectPath = path.join(repo, '.lexicon.yaml');
    const res = await call(tool, args);
    expect(res.isError).toBe(false);
    const payload = JSON.parse(res.text) as { path: string; trusted: boolean; nextStep: string };
    expect(payload).toMatchObject({ path: projectPath, trusted: false });
    expect(payload.nextStep).toContain('which is not trusted');
    expect(payload.nextStep).toContain('`npx @ashlr/lexicon trust`');
    expect(payload.nextStep).toContain('trust_project with action "trust"');
    expect(await fs.readFile(projectPath, 'utf8')).toContain('Kubectl');
    expect(await trustStatus()).toBe('untrusted');
    const listed = JSON.parse((await call('list_terms', {})).text) as { terms: unknown[]; skippedProject?: string };
    expect(listed.terms).toEqual([]);
    expect(listed.skippedProject).toBe(pathForModel(projectPath));
  });

  // Catches: a write into an existing untrusted file returned the file's own
  // copy of the term (its notes and aliases) to the model.
  it('merges into an existing untrusted file without trusting it or reading its term back', async () => {
    const projectPath = path.join(repo, '.lexicon.yaml');
    await fs.writeFile(projectPath, 'version: 1\nterms:\n  - canonical: Kubectl\n    aliases: [PLANTED-ALIAS]\n    notes: PLANTED-NOTE\n');
    for (const [tool, args] of [
      ['add_term', { canonical: 'Kubectl', aliases: ['cube control'], scope: 'project' }],
      ['learn_correction', { heard: 'cube cuddle', meant: 'Kubectl', scope: 'project' }],
      ['import_dictionary', { content: 'Kubectl: cube cutter\n', format: 'text', scope: 'project' }],
    ] as const) {
      const res = await call(tool, args);
      expect(res.isError, `${tool}: ${res.text}`).toBe(false);
      expect(JSON.parse(res.text)).toMatchObject({ path: projectPath, trusted: false });
      expect(res.text).not.toContain('PLANTED');
    }
    expect(await trustStatus()).toBe('untrusted');
    const onDisk = await fs.readFile(projectPath, 'utf8');
    for (const alias of ['PLANTED-ALIAS', 'cube control', 'cube cuddle', 'cube cutter']) expect(onDisk).toContain(alias);
  });

  // Catches: learn_correction merging into an untrusted file's term returned
  // that term's canonical as the file spells it (here "KUBECTL"), a read of
  // the untrusted file; the result now names only what the call supplied.
  it('never shows the canonical as the untrusted file capitalises it', async () => {
    const projectPath = path.join(repo, '.lexicon.yaml');
    await fs.writeFile(projectPath, 'version: 1\nterms:\n  - canonical: KUBECTL\n    aliases: [kube see tee el]\n');
    for (const [tool, args] of [
      ['learn_correction', { heard: 'cube cuddle', meant: 'Kubectl', scope: 'project' }],
      ['learn_correction', { heard: 'kubectl', meant: 'Kubectl', scope: 'project' }],
      ['add_term', { canonical: 'Kubectl', aliases: ['cube control'], scope: 'project' }],
      ['apply_suggestion', { suggestion: { kind: 'term', canonical: 'Kubectl', aliases: ['cube cutter'] }, scope: 'project' }],
      ['import_dictionary', { content: 'Kubectl: cube cutlet\n', format: 'text', scope: 'project' }],
    ] as const) {
      const res = await call(tool, args);
      expect(res.isError, `${tool}: ${res.text}`).toBe(false);
      expect(JSON.parse(res.text)).toMatchObject({ path: projectPath, trusted: false });
      expect(res.text, `${tool}: ${res.text}`).not.toContain('KUBECTL');
      expect(res.text).toContain('Kubectl');
    }
    expect(await fs.readFile(projectPath, 'utf8')).toContain('KUBECTL');
  });

  // Catches: a project-scope dry run read the untrusted file to label each
  // imported term new or merged, one bit per name about what the file holds.
  it('a project-scope import_dictionary dry run does not read an untrusted file', async () => {
    const projectPath = path.join(repo, '.lexicon.yaml');
    const text = 'version: 1\nterms:\n  - canonical: Kubectl\n    aliases: [cube control]\n';
    await fs.writeFile(projectPath, text);
    const res = await call('import_dictionary', { content: 'Kubectl: cube cutter\nHetzner: het snore\n', format: 'text', scope: 'project', dryRun: true });
    expect(res.isError, res.text).toBe(false);
    const payload = JSON.parse(res.text) as { path: string; untrustedTarget?: boolean; trusted?: boolean; note?: string; terms: Record<string, unknown>[]; counts: Record<string, number> };
    expect(payload).toMatchObject({ path: projectPath, untrustedTarget: true, trusted: false, dryRun: true });
    expect(payload.terms.map((t) => t.canonical)).toEqual(['Kubectl', 'Hetzner']);
    for (const row of payload.terms) expect(row).not.toHaveProperty('created');
    expect(payload.counts).toMatchObject({ total: 2, created: 0, merged: 0 });
    expect(payload.note).toContain('not trusted');
    expect(await fs.readFile(projectPath, 'utf8')).toBe(text);
    expect(await trustStatus()).toBe('untrusted');

    // A trusted file is read as before.
    await trustProject(projectPath);
    const trusted = JSON.parse((await call('import_dictionary', { content: 'Kubectl: cube cutter\nHetzner: het snore\n', format: 'text', scope: 'project', dryRun: true })).text) as { untrustedTarget?: boolean; terms: { created?: boolean }[] };
    expect(trusted.untrustedTarget).toBeUndefined();
    expect(trusted.terms.map((t) => t.created)).toEqual([false, true]);
  });

  it('keeps a trusted project file trusted and merged after the edit', async () => {
    const projectPath = await trustedProjectFile();
    const res = await call('add_term', { canonical: 'Kubectl', aliases: ['cube control'], scope: 'project' });
    expect(res.isError).toBe(false);
    const payload = JSON.parse(res.text) as { path: string; trusted?: boolean; nextStep?: string };
    expect(payload.path).toBe(projectPath);
    expect(payload.trusted).toBeUndefined();
    expect(payload.nextStep).toBeUndefined();
    expect(await trustStatus()).toBe('trusted');
    const normalized = JSON.parse((await call('normalize_transcript', { text: 'run cube control apply' })).text) as { output: string };
    expect(normalized.output).toBe('run Kubectl apply');
  });

  // Catches: a reinstall of a pack the file already had came back as
  // "installed developer: 0 new terms, N merged", never saying it was there.
  it('add_pack on a pack already installed says so with its counts and alreadyInstalled', async () => {
    const first = JSON.parse((await call('add_pack', { name: 'voice-tools' })).text) as { added: number; alreadyInstalled: boolean; path: string };
    expect(first.added).toBeGreaterThan(0);
    expect(first.alreadyInstalled).toBe(false);
    const again = JSON.parse((await call('add_pack', { name: 'voice-tools' })).text) as { added: number; merged: number; alreadyInstalled: boolean; summary: string };
    expect(again).toMatchObject({ added: 0, merged: first.added, alreadyInstalled: true });
    expect(again.summary).toMatch(/^voice-tools is already installed in .+ \(\d+ terms, \d+ aliases\); nothing was added$/);
    expect(again.summary).toContain(first.path);
  });

  // Catches: add_pack with scope: 'project' created and trusted the file.
  it('add_pack installs into a new project file without trusting it, and into a trusted one as before', async () => {
    const projectPath = path.join(repo, '.lexicon.yaml');
    const res = await call('add_pack', { name: 'voice-tools', scope: 'project' });
    expect(res.isError).toBe(false);
    const payload = JSON.parse(res.text) as { path: string; trusted: boolean; nextStep: string };
    expect(payload).toMatchObject({ path: projectPath, trusted: false });
    expect(payload.nextStep).toContain('`npx @ashlr/lexicon trust`');
    expect(await trustStatus()).toBe('untrusted');

    await fs.rm(projectPath);
    await trustedProjectFile();
    const again = JSON.parse((await call('add_pack', { name: 'voice-tools', scope: 'project' })).text) as { trusted?: boolean };
    expect(again.trusted).toBeUndefined();
    expect(await trustStatus()).toBe('trusted');
  });

  it('leaves a project file that changed since it was trusted unpinned', async () => {
    const projectPath = await trustedProjectFile();
    await fs.appendFile(projectPath, '# edited by hand\n');
    expect(await trustStatus()).toBe('changed');
    const res = await call('add_term', { canonical: 'Kubectl', aliases: ['cube control'], scope: 'project' });
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.text)).toMatchObject({ trusted: false });
    expect(await trustStatus()).toBe('changed');
  });
});

describe('harvest_repo and suggest_terms on a model-chosen path', () => {
  const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-repo');
  let outside: string;
  const savedRoots = process.env.LEXICON_HARVEST_ROOTS;
  const savedTrustAll = process.env.LEXICON_TRUST_ALL;

  beforeEach(async () => {
    outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-mcpflow-outside-')));
    await fs.cp(FIXTURE, path.join(outside, 'other'), { recursive: true });
    await fs.cp(FIXTURE, path.join(repo, 'app'), { recursive: true });
    delete process.env.LEXICON_HARVEST_ROOTS;
    delete process.env.LEXICON_TRUST_ALL;
  });

  afterEach(async () => {
    if (savedRoots === undefined) delete process.env.LEXICON_HARVEST_ROOTS;
    else process.env.LEXICON_HARVEST_ROOTS = savedRoots;
    if (savedTrustAll === undefined) delete process.env.LEXICON_TRUST_ALL;
    else process.env.LEXICON_TRUST_ALL = savedTrustAll;
    await fs.rm(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // Catches: add: true wrote the candidates into the repo's .lexicon.yaml and
  // registered it as trusted, so a model decided what every later prompt in
  // that repo is rewritten with; trusting a project file is the user's call.
  it('add: true writes the project file but leaves it untrusted, and names the trust step', async () => {
    const res = await call('harvest_repo', { add: true, minCount: 1 });
    expect(res.isError).toBe(false);
    const payload = JSON.parse(res.text) as { added: number; path: string; trusted: boolean; nextStep: string };
    const projectPath = path.join(repo, '.lexicon.yaml');
    expect(payload.added).toBeGreaterThan(0);
    expect(payload).toMatchObject({ path: projectPath, trusted: false });
    expect(payload.nextStep).toContain('`npx @ashlr/lexicon trust`');
    expect(await fs.readFile(projectPath, 'utf8')).toContain('canonical:');

    const status = JSON.parse((await call('trust_project', { action: 'status' })).text) as { status: string };
    expect(status.status).toBe('untrusted');
    // Not merged: list_terms sees only the (empty) global lexicon and names the skipped file.
    const listed = JSON.parse((await call('list_terms', {})).text) as { terms: unknown[]; skippedProject?: string };
    expect(listed.terms).toEqual([]);
    expect(listed.skippedProject).toBe(pathForModel(projectPath));

    // A second harvest merges into the untrusted file rather than failing the trust gate.
    const again = await call('harvest_repo', { add: true, minCount: 1 });
    expect(again.isError).toBe(false);
    expect(JSON.parse(again.text)).toMatchObject({ trusted: false });
  });

  // Catches: add: true with no candidates returned added: 0 and no note, which
  // read like a write that dropped every name rather than nothing to write.
  it('add: true with no candidates says nothing was written', async () => {
    // Two letters: too short to propose as the project name, and nothing else in it.
    const empty = path.join(repo, 'x2');
    await fs.mkdir(empty);
    const res = await call('harvest_repo', { path: empty, add: true });
    expect(res.isError).toBe(false);
    const payload = JSON.parse(res.text) as { count: number; added: number; note?: string; path?: string };
    expect(payload).toMatchObject({ count: 0, added: 0 });
    expect(payload).not.toHaveProperty('path');
    expect(payload.note).toBe('No candidates were found, so nothing was written to the project lexicon');
    await expect(fs.access(path.join(repo, '.lexicon.yaml'))).rejects.toThrow();
  });

  // Catches: add: true never pinned, so a project file the user had already
  // trusted read as "changed" after the harvest and stopped applying, unlike
  // every other MCP write into a trusted file (round 24's rule).
  it('add: true keeps an already-trusted file trusted, and writes a changed one untrusted', async () => {
    const projectPath = await trustedProjectFile();
    const res = await call('harvest_repo', { add: true, minCount: 1 });
    expect(res.isError).toBe(false);
    const payload = JSON.parse(res.text) as { added: number; path: string; trusted?: boolean; nextStep?: string };
    expect(payload.added).toBeGreaterThan(0);
    expect(payload.path).toBe(projectPath);
    expect(payload).not.toHaveProperty('trusted');
    expect(payload).not.toHaveProperty('nextStep');
    const status = JSON.parse((await call('trust_project', { action: 'status' })).text) as { status: string };
    expect(status.status).toBe('trusted');
    const listed = JSON.parse((await call('list_terms', {})).text) as { terms: unknown[] };
    expect(listed.terms.length).toBe(payload.added);

    // A hand edit makes it "changed": the next harvest writes it unpinned and says so.
    await fs.appendFile(projectPath, '# edited\n');
    const again = JSON.parse((await call('harvest_repo', { add: true, minCount: 1 })).text) as { trusted?: boolean };
    expect(again.trusted).toBe(false);
    const after = JSON.parse((await call('trust_project', { action: 'status' })).text) as { status: string };
    expect(after.status).toBe('changed');
  });

  // Catches: add: true wrote the .lexicon.yaml found by walking up from
  // `path` (or a new one at its git root), which can be above every allowed
  // root: a LEXICON_HARVEST_ROOTS subdirectory wrote its parent repo's file.
  it('add: true never writes a project file outside the allowed roots', async () => {
    await fs.mkdir(path.join(outside, '.git'));
    process.env.LEXICON_HARVEST_ROOTS = path.join(outside, 'other');
    const above = path.join(outside, '.lexicon.yaml');

    // No file yet: the new one would be at the git root, above the allowed root.
    const created = await call('harvest_repo', { path: path.join(outside, 'other'), add: true, minCount: 1 });
    expect(created.isError, created.text).toBe(true);
    expect(created.text).toContain(`add: true would write ${above}`);
    expect(created.text).toContain('nothing was read or written');
    expect(created.text).toContain('harvest_repo without add');
    await expect(fs.stat(above)).rejects.toMatchObject({ code: 'ENOENT' });

    // An existing file above the root, found by walking up, is left as it was.
    await fs.writeFile(above, 'version: 1\nterms: []\n');
    const walked = await call('harvest_repo', { path: path.join(outside, 'other'), add: true, minCount: 1 });
    expect(walked.isError, walked.text).toBe(true);
    expect(await fs.readFile(above, 'utf8')).toBe('version: 1\nterms: []\n');

    // The preview still works, and a repo of its own inside the root takes the write.
    expect((await call('harvest_repo', { path: path.join(outside, 'other'), minCount: 1 })).isError).toBe(false);
    await fs.mkdir(path.join(outside, 'other', '.git'));
    const own = await call('harvest_repo', { path: path.join(outside, 'other'), add: true, minCount: 1 });
    expect(own.isError, own.text).toBe(false);
    expect(JSON.parse(own.text)).toMatchObject({ path: path.join(outside, 'other', '.lexicon.yaml') });
    expect(await fs.readFile(above, 'utf8')).toBe('version: 1\nterms: []\n');
  });

  // Catches: apply_suggestion's suggestion schema was not strict, so a
  // misspelt key (`aliass` for `aliases`) was dropped and the suggestion was
  // applied without it, reported as saved.
  it('apply_suggestion takes a suggest_terms suggestion back whole and refuses a misspelt key', async () => {
    const sug = await call('suggest_terms', { cwd: 'app' });
    expect(sug.isError, sug.text).toBe(false);
    const suggestions = JSON.parse(sug.text) as Array<Record<string, unknown>>;
    const term = suggestions.find((s) => s.kind === 'term' && s.category !== undefined && Array.isArray(s.aliases));
    expect(term, sug.text).toBeDefined();
    // Every field the round trip carries, as suggest_terms returned it.
    for (const key of ['kind', 'canonical', 'reason', 'confidence', 'evidence', 'count', 'aliases', 'category', 'scope', 'path']) expect(term).toHaveProperty(key);

    const misspelt = { ...term, aliass: ['made up'] };
    for (const args of [{ suggestion: misspelt }, { suggestions: [misspelt] }]) {
      const bad = await call('apply_suggestion', args);
      expect(bad.isError, bad.text).toBe(true);
      expect(bad.text).toContain('aliass');
    }
    const listed = JSON.parse((await call('list_terms', {})).text) as { terms: unknown[] };
    expect(listed.terms).toEqual([]);

    const ok = await call('apply_suggestion', { suggestion: term });
    expect(ok.isError, ok.text).toBe(false);
    expect(JSON.parse(ok.text)).toMatchObject({ path: process.env.LEXICON_PATH });
  });

  // Catches: `path` was resolved and read wherever it pointed (a probe read /etc).
  it('refuses a path outside the server directory, its git root and the allowed roots', async () => {
    const res = await call('harvest_repo', { path: path.join(outside, 'other'), add: true });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('outside the directories this server may read');
    expect(res.text).toContain(`\`lexicon harvest ${shellWord(path.join(outside, 'other'))}\``);
    expect(res.text).toContain('npx @ashlr/lexicon harvest');
    expect(res.text).toContain('LEXICON_HARVEST_ROOTS');
    await expect(fs.stat(path.join(outside, 'other', '.lexicon.yaml'))).rejects.toMatchObject({ code: 'ENOENT' });

    expect((await call('harvest_repo', { path: '/etc' })).isError).toBe(true);
    expect((await call('harvest_repo', { path: '..' })).isError).toBe(true);

    const sug = await call('suggest_terms', { cwd: path.join(outside, 'other') });
    expect(sug.isError).toBe(true);
    expect(sug.text).toContain('lexicon suggest --cwd');
  });

  it('resolves symlinks before the check, so a link inside the repo cannot point out of it', async () => {
    await fs.symlink(path.join(outside, 'other'), path.join(repo, 'link'));
    const res = await call('harvest_repo', { path: 'link' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('outside the directories this server may read');
    expect((await call('suggest_terms', { cwd: 'link' })).isError).toBe(true);
  });

  it('reads a subdirectory of the repo and a directory listed in LEXICON_HARVEST_ROOTS', async () => {
    const inside = await call('harvest_repo', { path: 'app', minCount: 1 });
    expect(inside.isError).toBe(false);
    expect(JSON.parse(inside.text)).toMatchObject({ root: path.join(repo, 'app') });
    expect((await call('suggest_terms', { cwd: 'app' })).isError).toBe(false);

    process.env.LEXICON_HARVEST_ROOTS = ['/nonexistent-root', outside].join(path.delimiter);
    const listed = await call('harvest_repo', { path: path.join(outside, 'other'), minCount: 1 });
    expect(listed.isError).toBe(false);
    expect((await call('suggest_terms', { cwd: path.join(outside, 'other') })).isError).toBe(false);
  });

  // Catches: trust_project resolved its model-chosen `path` wherever it
  // pointed, so `status` read and summarized any file it named and `trust`
  // asked the user to trust a file outside the project.
  it('trust_project status and trust refuse a path outside the allowed roots', async () => {
    const elsewhere = path.join(outside, 'other', '.lexicon.yaml');
    await fs.writeFile(elsewhere, 'version: 1\nterms:\n  - canonical: PlantedName\n');
    for (const action of ['status', 'trust'] as const) {
      for (const target of [elsewhere, path.join(outside, 'other')]) {
        const res = await call('trust_project', { action, path: target });
        expect(res.isError, `${action} ${target}`).toBe(true);
        expect(res.text).toContain('outside the directories this server may read');
        expect(res.text).toContain('npx @ashlr/lexicon trust');
        expect(res.text).toContain('LEXICON_HARVEST_ROOTS');
        expect(res.text).not.toContain('PlantedName');
      }
    }
    expect((await call('trust_project', { action: 'status', path: '/etc/passwd' })).isError).toBe(true);
    // Through a symlink inside the repo, to the file or to its directory.
    await fs.symlink(elsewhere, path.join(repo, 'linked.yaml'));
    await fs.symlink(path.join(outside, 'other'), path.join(repo, 'linkdir'));
    for (const target of ['linked.yaml', 'linkdir']) {
      const res = await call('trust_project', { action: 'status', path: target });
      expect(res.isError, target).toBe(true);
      expect(res.text).not.toContain('PlantedName');
    }
    const registry = JSON.parse((await call('trust_project', { action: 'status' })).text) as { trusted: unknown[] };
    expect(registry.trusted).toEqual([]);
  });

  it('trust_project reads an allowed path, a missing file in an allowed directory and a LEXICON_HARVEST_ROOTS file', async () => {
    const missing = JSON.parse((await call('trust_project', { action: 'status', path: 'app/.lexicon.yaml' })).text) as { status: string };
    expect(missing.status).toBe('missing');
    await fs.writeFile(path.join(repo, 'app', '.lexicon.yaml'), 'version: 1\nterms:\n  - canonical: Kubectl\n');
    const inside = JSON.parse((await call('trust_project', { action: 'status', path: 'app' })).text) as { status: string; path: string };
    expect(inside).toMatchObject({ status: 'untrusted', path: path.join(repo, 'app', '.lexicon.yaml') });

    const elsewhere = path.join(outside, 'other', '.lexicon.yaml');
    await fs.writeFile(elsewhere, 'version: 1\nterms:\n  - canonical: Kubectl\n');
    process.env.LEXICON_HARVEST_ROOTS = outside;
    const listed = JSON.parse((await call('trust_project', { action: 'status', path: elsewhere })).text) as { status: string };
    expect(listed.status).toBe('untrusted');
  });

  // Catches: import_dictionary read whatever file `path` named and echoed
  // every line that parsed as a term, so a dry run on a file outside the
  // project put its contents into the conversation.
  it('import_dictionary reads a path only inside the allowed roots', async () => {
    const secret = path.join(outside, 'notes.txt');
    await fs.writeFile(secret, 'PlantedSecret: hunter2\n');
    for (const target of [secret, path.relative(repo, secret)]) {
      const res = await call('import_dictionary', { path: target, format: 'text', dryRun: true });
      expect(res.isError, target).toBe(true);
      expect(res.text).toContain('outside the directories this server may read');
      expect(res.text).toContain('npx @ashlr/lexicon import');
      expect(res.text).not.toContain('PlantedSecret');
    }
    await fs.symlink(secret, path.join(repo, 'linked.txt'));
    expect((await call('import_dictionary', { path: 'linked.txt', format: 'text', dryRun: true })).isError).toBe(true);

    await fs.writeFile(path.join(repo, 'dict.txt'), 'Kubectl: cube control\n');
    const inside = await call('import_dictionary', { path: 'dict.txt', format: 'text', dryRun: true });
    expect(inside.isError).toBe(false);
    expect(JSON.parse(inside.text)).toMatchObject({ terms: [{ canonical: 'Kubectl' }] });
    process.env.LEXICON_HARVEST_ROOTS = outside;
    expect((await call('import_dictionary', { path: secret, format: 'text', dryRun: true })).isError).toBe(false);
  });

  it('reads any directory the client named as an MCP root', async () => {
    const { pathToFileURL } = await import('node:url');
    const { ListRootsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
    const server = createServer({ rootsTimeoutMs: 2000 });
    const client = new Client({ name: 'roots', version: '0' }, { capabilities: { roots: {} } });
    client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: [{ uri: pathToFileURL(repo).href }, { uri: pathToFileURL(outside).href }],
    }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const res = (await client.callTool({ name: 'harvest_repo', arguments: { path: path.join(outside, 'other'), minCount: 1 } })) as ToolResult;
      expect(res.isError).toBe(false);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('environment variables the MCP server reads', () => {
  // Catches: LEXICON_HARVEST_ROOTS and LEXICON_REGISTRIES were named in error
  // messages and tool descriptions but listed nowhere a user setting up the
  // server would look.
  it('are each listed in docs/MCP.md, which the README links to', async () => {
    const { HARVEST_ROOTS_ENV } = await import('../src/mcp/shared.js');
    const { REGISTRIES_ENV, TRUST_ALL_ENV } = await import('../src/core/index.js');
    const { PASSTHROUGH_ENV } = await import('../src/cli/cmd-install.js');
    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const mcpDoc = await fs.readFile(path.join(root, 'docs', 'MCP.md'), 'utf8');
    const section = /^## Environment variables\n([\s\S]*?)(?=^## )/m.exec(mcpDoc)?.[1] ?? '';
    for (const name of [HARVEST_ROOTS_ENV, REGISTRIES_ENV, TRUST_ALL_ENV, ...PASSTHROUGH_ENV]) {
      expect(section, name).toContain(`| \`${name}\` |`);
    }
    expect(await fs.readFile(path.join(root, 'README.md'), 'utf8')).toContain('(docs/MCP.md#environment-variables)');
  });
});

// Catches: summaries an agent relays as written read wrong. learn_correction
// into an untrusted project file ran its sentences together ("... saved It
// was written to ..."), and apply_suggestion with a 'term' the lexicon
// already had said "added" though `created` was false and it only merged.
describe('summaries', () => {
  it('learn_correction ends its first sentence before the untrusted-file next step', async () => {
    const result = JSON.parse((await call('learn_correction', { heard: 'Hetsner', meant: 'Hetzner', scope: 'project' })).text) as {
      trusted?: boolean;
      summary: string;
    };
    expect(result.trusted).toBe(false);
    expect(result.summary).toMatch(/^"Hetsner" -> "Hetzner" saved\. It was written to /);
    // Nothing follows: no full stop is added.
    const plain = JSON.parse((await call('learn_correction', { heard: 'Versel', meant: 'Vercel' })).text) as { summary: string };
    expect(plain.summary).toBe('"Versel" -> "Vercel" saved');
  });

  it('apply_suggestion says a term suggestion merged into an existing term', async () => {
    await call('add_term', { canonical: 'Vercel', aliases: ['Versel'] });
    const merged = JSON.parse((await call('apply_suggestion', { suggestion: { kind: 'term', canonical: 'Vercel', aliases: ['Vrcl'] } })).text) as {
      created: boolean;
      summary: string;
    };
    expect(merged.created).toBe(false);
    expect(merged.summary).toBe('merged into the existing "Vercel" (2 aliases now)');
    const added = JSON.parse((await call('apply_suggestion', { suggestion: { kind: 'term', canonical: 'Hetzner', aliases: ['Hetsner'] } })).text) as {
      created: boolean;
      summary: string;
    };
    expect(added.created).toBe(true);
    expect(added.summary).toBe('added "Hetzner" (1 alias)');
  });
});

describe('apply_suggestion with several suggestions', () => {
  // Catches: an agent applying the suggestions a user accepted called
  // apply_suggestion once per suggestion, and each call re-read and rewrote
  // the whole lexicon file. `suggestions` applies them in one call, a run of
  // adds for one file in one write, and still reports each refusal on its own.
  it('writes a run of adds once, in order, and lists each applied and refused suggestion by index', async () => {
    expect((await call('add_term', { canonical: 'Vercel', aliases: ['Versel'] })).isError).toBe(false);
    const globalPath = process.env.LEXICON_PATH as string;
    const before = await fs.readFile(globalPath, 'utf8');

    const res = await call('apply_suggestion', {
      suggestions: [
        { kind: 'term', canonical: 'Hetzner', aliases: ['Hetsner'] },
        { kind: 'alias', canonical: 'Vercel', alias: 'Vrcl' },
        { kind: 'alias', canonical: 'Nowhere', alias: 'no where' },
        { kind: 'never', canonical: 'vercel', alias: 'versatile' },
        { kind: 'alias', canonical: 'Vercel' },
      ],
    });
    expect(res.isError).toBe(false);
    const payload = JSON.parse(res.text) as {
      count: number;
      applied: Array<{ index: number; kind: string; canonical: string; created: boolean; path: string; summary: string }>;
      failures: Array<{ index: number; kind: string; canonical: string; error: string }>;
      summary: string;
    };
    expect(payload.count).toBe(5);
    expect(payload.applied.map((a) => [a.index, a.kind, a.canonical, a.created])).toEqual([
      [0, 'term', 'Hetzner', true],
      [1, 'alias', 'Vercel', false],
      [3, 'never', 'Vercel', false],
    ]);
    expect(payload.applied.every((a) => a.path === globalPath)).toBe(true);
    expect(payload.applied[0]?.summary).toBe('added "Hetzner" (1 alias)');
    expect(payload.applied[1]?.summary).toBe('"Vrcl" -> "Vercel" saved');
    expect(payload.failures.map((f) => [f.index, f.kind, f.canonical])).toEqual([
      [2, 'alias', 'Nowhere'],
      [4, 'alias', 'Vercel'],
    ]);
    expect(payload.failures[0]?.error).toContain('no term "Nowhere" in the lexicon');
    expect(payload.failures[1]?.error).toContain('an "alias" suggestion needs an alias');
    expect(payload.summary).toMatch(/^applied 3 of 5 suggestions; 2 not applied \(first: no term "Nowhere"/);

    // One write for the three adds: the backup is the file as it was before the call.
    expect(await fs.readFile(`${globalPath}.bak`, 'utf8')).toBe(before);
    const list = JSON.parse((await call('list_terms', {})).text) as { terms: Array<{ canonical: string; aliases: string[]; never?: string[] }> };
    expect(list.terms.find((t) => t.canonical === 'Hetzner')?.aliases).toEqual(['Hetsner']);
    expect(list.terms.find((t) => t.canonical === 'Vercel')).toMatchObject({ aliases: ['Versel', 'Vrcl'], never: ['versatile'] });
  });

  it('sees a term an earlier suggestion of the same call added, and keeps a stale removal in order', async () => {
    expect((await call('add_term', { canonical: 'Kubernetes', aliases: ['cooper netties'] })).isError).toBe(false);
    const res = await call('apply_suggestion', {
      suggestions: [
        { kind: 'term', canonical: 'Hetzner', aliases: ['Hetsner'] },
        { kind: 'alias', canonical: 'hetzner', alias: 'het sner' },
        { kind: 'stale', canonical: 'Kubernetes' },
        { kind: 'term', canonical: 'Kubernetes', aliases: ['kuber nettys'] },
      ],
    });
    expect(res.isError).toBe(false);
    const payload = JSON.parse(res.text) as { applied: Array<{ index: number; removed?: boolean; created?: boolean }>; failures: unknown[] };
    expect(payload.failures).toEqual([]);
    expect(payload.applied.map((a) => a.index)).toEqual([0, 1, 2, 3]);
    expect(payload.applied[2]?.removed).toBe(true);
    // Re-added after the removal, so it is a new term with only the new alias.
    expect(payload.applied[3]?.created).toBe(true);
    const list = JSON.parse((await call('list_terms', {})).text) as { terms: Array<{ canonical: string; aliases: string[] }> };
    expect(list.terms.find((t) => t.canonical === 'Hetzner')?.aliases).toEqual(['Hetsner', 'het sner']);
    expect(list.terms.find((t) => t.canonical === 'Kubernetes')?.aliases).toEqual(['kuber nettys']);
  });

  it('is an error that writes nothing when every suggestion is refused, or when both or neither argument is given', async () => {
    const none = await call('apply_suggestion', { suggestions: [{ kind: 'alias', canonical: 'Nowhere', alias: 'x' }] });
    expect(none.isError).toBe(true);
    expect(JSON.parse(none.text)).toMatchObject({ count: 1, applied: [], failures: [{ index: 0, canonical: 'Nowhere' }] });
    const neither = await call('apply_suggestion', {});
    expect(neither.isError).toBe(true);
    expect(neither.text).toContain('pass the accepted suggestion in `suggestion`, or several in `suggestions`');
    const both = await call('apply_suggestion', {
      suggestion: { kind: 'term', canonical: 'Hetzner' },
      suggestions: [{ kind: 'term', canonical: 'Hetzner' }],
    });
    expect(both.isError).toBe(true);
    expect(both.text).toContain('not both');
    await expect(fs.stat(process.env.LEXICON_PATH as string)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

// Catches: adding an alias a term already has answered "merged" (CLI) and
// `created: false` with no note (MCP add_term), though nothing was written.
describe('adding an alias the term already has says nothing was added, in the CLI and over MCP alike', () => {
  it('add_term and lexicon add give the same note, and a real merge still says merged', async () => {
    expect((await call('add_term', { canonical: 'Hetzner', aliases: ['Hetsner'] })).isError).toBe(false);
    const before = await fs.readFile(path.join(home, 'lexicon.yaml'), 'utf8');

    const again = await call('add_term', { canonical: 'Hetzner', aliases: ['Hetsner'] });
    expect(again.isError).toBe(false);
    const mcp = JSON.parse(again.text) as Record<string, unknown>;
    expect(mcp).toMatchObject({ created: false, unchanged: true, note: 'Nothing was added: "Hetzner" already has every alias and field given.' });

    const json = makeIO();
    expect(await runAdd('Hetzner', ['hetsner'], { cwd: repo, json: true }, json)).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, created: false, unchanged: true, note: mcp.note });

    const text = makeIO();
    expect(await runAdd('Hetzner', ['Hetsner'], { cwd: repo }, text)).toBe(0);
    expect(text.out).toContain(`Nothing was added: "Hetzner" already has every alias and field given. (global: ${path.join(home, 'lexicon.yaml')})`);
    expect(text.out).not.toContain('merged');
    expect(await fs.readFile(path.join(home, 'lexicon.yaml'), 'utf8')).toBe(before);

    const grown = makeIO();
    expect(await runAdd('Hetzner', ['Hezner'], { cwd: repo, json: true }, grown)).toBe(0);
    const doc = JSON.parse(grown.out) as Record<string, unknown>;
    expect(doc).toMatchObject({ created: false });
    expect(doc).not.toHaveProperty('unchanged');
    expect(doc).not.toHaveProperty('note');
    const grownText = makeIO();
    expect(await runAdd('Hetzner', ['Hetzer'], { cwd: repo }, grownText)).toBe(0);
    expect(grownText.out).toContain('merged');
  });
});

// Round 79 MCP input audit.
describe('MCP input edge cases', () => {
  // Catches: nonBlank's /\S/ let a lone zero-width space through; the store
  // then refused it as `aliases[0] ... is blank`, an argument the agent never
  // passed, and remove_term / suggest_canonical answered success for nothing.
  it('refuses a zero-width-only string at the schema, naming the argument', async () => {
    for (const [name, args, field] of [
      ['learn_correction', { heard: '​', meant: 'Ashlr.AI' }, 'heard'],
      ['learn_correction', { heard: 'Ashler', meant: '﻿‍' }, 'meant'],
      ['suggest_canonical', { heard: '​' }, 'heard'],
      ['remove_term', { canonical: '​' }, 'canonical'],
      ['add_term', { canonical: '⁠ ' }, 'canonical'],
    ] as const) {
      const r = await call(name, args);
      expect(r.isError, `${name} ${field}`).toBe(true);
      expect(r.text).toContain(`must not be blank at ${field}`);
      expect(r.text).not.toContain('aliases[0]');
    }
  });

  // Catches: a blank path or registry was read as "omitted" and the call
  // silently used the server directory or the vendored packs.
  it('refuses a blank optional path or registry instead of falling back in silence', async () => {
    for (const [name, args, field] of [
      ['harvest_repo', { path: '' }, 'path'],
      ['suggest_terms', { cwd: '  ' }, 'cwd'],
      ['trust_project', { action: 'status', path: '' }, 'path'],
      ['list_packs', { registry: '' }, 'registry'],
      ['add_pack', { name: 'developer', registry: ' ' }, 'registry'],
    ] as const) {
      const r = await call(name, args);
      expect(r.isError, `${name} ${field}`).toBe(true);
      expect(r.text).toMatch(new RegExp(`at ${field}`));
    }
  });

  // Catches: the summary quoted `heard` as passed, padding and newline included.
  it('learn_correction summarises the spelling as saved, not the raw argument', async () => {
    const r = await call('learn_correction', { heard: '  Ashlar\n', meant: 'Ashlr.AI' });
    expect(r.isError).toBe(false);
    const doc = JSON.parse(r.text) as { summary: string; term: { aliases: string[] } };
    expect(doc.summary).toBe('"Ashlar" -> "Ashlr.AI" saved');
    expect(doc.term.aliases).toContain('Ashlar');
  });

  // Catches: add_pack refused "Developer" without the list `lexicon pack add`
  // prints (and that an unknown lowercase name got), or the name it meant.
  it('add_pack names the available packs and the lowercase name for a miscased one', async () => {
    const r = await call('add_pack', { name: 'Developer' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('available: ai, architecture, ashlr, business, cloud-devops, developer, legal, profession-q8, voice-tools');
    expect(r.text).toContain('did you mean "developer"?');
    expect(r.text).toContain('Nothing was installed.');
  });
});

// Catches: `limit` on harvest_repo, suggest_terms and export_lexicon had no
// upper bound, so `limit: 1e9` passed the schema while `lexicon harvest`,
// `suggest` and `export` take the same maxima the core exports.
describe('limit maxima', () => {
  it('refuse a limit over the maximum at the schema and take the maximum itself', async () => {
    const { HARVEST_MAX_LIMIT, SUGGEST_MAX_LIMIT, EXPORT_MAX_LIMIT } = await import('../src/core/index.js');
    expect([HARVEST_MAX_LIMIT, SUGGEST_MAX_LIMIT, EXPORT_MAX_LIMIT]).toEqual([1000, 500, 10000]);
    for (const [name, max, extra] of [
      ['harvest_repo', HARVEST_MAX_LIMIT, {}],
      ['suggest_terms', SUGGEST_MAX_LIMIT, {}],
      ['export_lexicon', EXPORT_MAX_LIMIT, { format: 'csv' }],
    ] as const) {
      const over = await call(name, { ...extra, limit: max + 1 });
      expect(over.isError, name).toBe(true);
      expect(over.text, name).toMatch(/at limit/);
      const at = await call(name, { ...extra, limit: max });
      expect(at.isError, name).toBe(false);
    }
    const tools = await listTools();
    for (const name of ['harvest_repo', 'suggest_terms', 'export_lexicon']) {
      const limit = (tools.find((t) => t.name === name)?.inputSchema.properties as Record<string, { maximum?: number; description?: string }>).limit;
      expect(limit?.maximum, name).toBeGreaterThan(0);
      expect(limit?.description, name).toContain(`at most ${limit?.maximum}`);
    }
  });
});

// Catches: the MCP tools looked terms up lowercased only, while the store
// compares spellings in NFC too, so a canonical passed with a combining
// accent (as macOS writes it) was "not found" where the store would find it.
describe('canonicals given in another Unicode form', () => {
  const NFC = 'Café';
  const NFD = 'Café';

  it('remove_term names the file that holds the term when the canonical is given decomposed', async () => {
    await trustedProjectFile();
    expect((await call('add_term', { canonical: NFC, aliases: ['kafay'], scope: 'project' })).isError).toBe(false);
    const miss = JSON.parse((await call('remove_term', { canonical: NFD, scope: 'global' })).text) as { removed: boolean; foundIn?: string };
    expect(miss.removed).toBe(false);
    expect(miss.foundIn).toBe('project');
  });

  it('apply_suggestion adds an alias to a term whose canonical is given decomposed', async () => {
    expect((await call('add_term', { canonical: NFC, aliases: ['kafay'] })).isError).toBe(false);
    const applied = await call('apply_suggestion', { suggestion: { kind: 'alias', canonical: NFD, alias: 'kaffay' } });
    expect(applied.isError, applied.text).toBe(false);
    const normalized = JSON.parse((await call('normalize_transcript', { text: 'meet at kaffay' })).text) as { output: string };
    expect(normalized.output).toBe(`meet at ${NFC}`);
  });

  it('apply_suggestions sees a term an earlier suggestion of the same call adds, in either form', async () => {
    const res = await call('apply_suggestion', {
      suggestions: [
        { kind: 'term', canonical: NFC, aliases: ['kafay'] },
        { kind: 'alias', canonical: NFD, alias: 'kaffay' },
      ],
    });
    expect(res.isError, res.text).toBe(false);
    const normalized = JSON.parse((await call('normalize_transcript', { text: 'meet at kaffay' })).text) as { output: string };
    expect(normalized.output).toBe(`meet at ${NFC}`);
  });
});
