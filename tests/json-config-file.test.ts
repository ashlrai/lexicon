/**
 * readJsonFile / writeJsonFile (src/util/json.ts): how `lexicon install`,
 * `uninstall`, `trust` and `serve` read and write the user's own JSON configs
 * (Claude's settings.json, MCP client configs, trust.json, serve.json). The
 * contract a user depends on: a missing file, a broken file and a good one
 * are told apart and reading never throws, so a broken config is reported
 * rather than overwritten; hand-edited JSONC is accepted; and a merge rewrites
 * only what changed, keeping the user's comments, indentation and file mode.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatJson, readJsonFile, writeJsonFile } from '../src/util/json.js';

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-json-'));
  dirs.push(dir);
  return dir;
}

describe('readJsonFile', () => {
  it('reports a missing file as not existing, with no error', async () => {
    expect(await readJsonFile(path.join(await scratch(), 'settings.json'))).toEqual({ exists: false });
  });

  it('parses a JSON file and hands back its text', async () => {
    const file = path.join(await scratch(), 'settings.json');
    const text = '{ "hooks": { "UserPromptSubmit": [] } }\n';
    await fs.writeFile(file, text);
    expect(await readJsonFile(file)).toEqual({ exists: true, text, value: { hooks: { UserPromptSubmit: [] } } });
  });

  it('reads an empty or whitespace-only file as {}', async () => {
    const file = path.join(await scratch(), 'mcp.json');
    await fs.writeFile(file, '  \n');
    expect((await readJsonFile(file)).value).toEqual({});
  });

  it('accepts comments and trailing commas (a hand-edited VS Code mcp.json)', async () => {
    const file = path.join(await scratch(), 'mcp.json');
    await fs.writeFile(file, '{\n  // my servers\n  "servers": { "a": { "command": "x", }, },\n}\n');
    expect((await readJsonFile(file)).value).toEqual({ servers: { a: { command: 'x' } } });
  });

  it('reports a file that does not parse as existing with an error, never throwing and never a value', async () => {
    const file = path.join(await scratch(), 'settings.json');
    await fs.writeFile(file, '{ "hooks": ');
    const read = await readJsonFile(file);
    expect(read.exists).toBe(true);
    expect(read.error).toEqual(expect.any(String));
    expect(read.value).toBeUndefined();
  });

  it('reports a path it cannot read (a directory) as existing with an error', async () => {
    const dir = await scratch();
    const read = await readJsonFile(dir);
    expect(read.exists).toBe(true);
    expect(read.error).toEqual(expect.any(String));
  });
});

describe('writeJsonFile', () => {
  it('creates missing parent directories and writes 2-space JSON with one trailing newline', async () => {
    const file = path.join(await scratch(), 'a', 'b', 'serve.json');
    await writeJsonFile(file, { port: 41733, token: 't' });
    const text = await fs.readFile(file, 'utf8');
    expect(text).toBe('{\n  "port": 41733,\n  "token": "t"\n}\n');
    expect(text).toBe(formatJson({ port: 41733, token: 't' }));
  });

  it('round-trips through readJsonFile', async () => {
    const file = path.join(await scratch(), 'trust.json');
    const value = { version: 1, projects: { '/repo': { sha256: 'abc' } } };
    await writeJsonFile(file, value);
    expect((await readJsonFile(file)).value).toEqual(value);
  });

  it('given the original text, changes only what differs and keeps comments and indentation', async () => {
    const file = path.join(await scratch(), 'settings.json');
    const original = '{\n    // keep me\n    "theme": "dark",\n    "mcpServers": {}\n}\n';
    await fs.writeFile(file, original);
    const read = await readJsonFile(file);
    const next = { ...(read.value as Record<string, unknown>), mcpServers: { lexicon: { command: 'lexicon-mcp' } } };
    await writeJsonFile(file, next, read.text);
    const text = await fs.readFile(file, 'utf8');
    expect(text).toContain('// keep me');
    expect(text).toContain('    "theme": "dark"');
    expect((await readJsonFile(file)).value).toEqual({ theme: 'dark', mcpServers: { lexicon: { command: 'lexicon-mcp' } } });
  });

  it('writes through a symlinked config to its target, leaving the link in place', async () => {
    const dir = await scratch();
    const real = path.join(dir, 'dotfiles-settings.json');
    const link = path.join(dir, 'settings.json');
    await fs.writeFile(real, '{}\n');
    await fs.symlink(real, link);
    await writeJsonFile(link, { a: 1 });
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await fs.readFile(real, 'utf8'))).toEqual({ a: 1 });
  });

  it.skipIf(process.platform === 'win32')('keeps a private file private (its mode survives the rewrite)', async () => {
    const file = path.join(await scratch(), 'serve.json');
    await fs.writeFile(file, '{}\n', { mode: 0o600 });
    await fs.chmod(file, 0o600);
    await writeJsonFile(file, { token: 'fake-token' });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });
});
