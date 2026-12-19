/**
 * harvest reads project manifests (pyproject.toml, Cargo.toml, go.mod) for
 * product and dependency names. These pin what a user sees in `lexicon harvest`
 * for a real-looking manifest, not how the parser is built.
 */
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harvestRepo } from '../src/core/index.js';

let repo: string;
beforeEach(async () => {
  repo = await fs.mkdtemp(path.join(tmpdir(), 'lexicon-harvest-manifest-'));
});
afterEach(async () => {
  await fs.rm(repo, { recursive: true, force: true });
});

async function harvest(files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(repo, name), text);
  const found = await harvestRepo(repo, { git: false, minCount: 1 });
  return new Map(found.map((c) => [c.canonical, c]));
}

describe('pyproject.toml', () => {
  it('names the project and its PEP 621 dependencies', async () => {
    const got = await harvest({
      'pyproject.toml': [
        '[project]',
        'name = "Quillwright"',
        'dependencies = ["fastapi>=0.100", "pydantic-settings", "uvicorn"]',
        '',
      ].join('\n'),
    });
    expect(got.get('Quillwright')).toMatchObject({ category: 'product', evidence: ['pyproject.toml#project.name'] });
    expect(got.get('fastapi')).toMatchObject({ category: 'identifier', evidence: ['pyproject.toml#project.dependencies'] });
    expect(got.has('pydantic-settings')).toBe(true);
  });

  it('keeps reading dependencies after one that carries extras', async () => {
    // "httpx[http2]" contains a ] before the list ends; the dependencies after
    // it must still be harvested.
    const got = await harvest({
      'pyproject.toml': '[project]\nname = "Quillwright"\ndependencies = [\n  "httpx[http2]>=0.27",\n  "sqlalchemy>=2",\n]\n',
    });
    expect(got.has('httpx')).toBe(true);
    expect(got.has('sqlalchemy')).toBe(true);
  });

  it('reads Poetry projects and skips the python constraint', async () => {
    const got = await harvest({
      'pyproject.toml': [
        '[tool.poetry]',
        'name = "Inkwell"',
        '',
        '[tool.poetry.dependencies]',
        'python = "^3.12"',
        'requests = "^2"',
        'beautifulsoup4 = "*"',
        '',
      ].join('\n'),
    });
    expect(got.get('Inkwell')).toMatchObject({ category: 'product' });
    expect(got.get('beautifulsoup4')).toMatchObject({ evidence: ['pyproject.toml#tool.poetry.dependencies'] });
    expect(got.has('python')).toBe(false);
    expect(got.has('Python')).toBe(false);
  });

  it('harvests only requirement names from the dependencies array', async () => {
    const got = await harvest({
      'pyproject.toml': [
        '[project]',
        '# dependencies = ["obsolete"]',
        'dependencies = [',
        '  "httpx[http2]; sys_platform == \'darwin\'",',
        '  # Ignore "commented" and the ] in this comment.',
        String.raw`  "platformdirs; os_name == \"posix\"",`,
        "  'sqlalchemy>=2',",
        ']',
        'keywords = ["unrelated"]',
      ].join('\n'),
    });
    const deps = [...got.values()].filter((c) => c.evidence.includes('pyproject.toml#project.dependencies'));
    expect(deps.map((c) => c.canonical).sort()).toEqual(['httpx', 'platformdirs', 'sqlalchemy']);
  });

  it('ignores a manifest with no project table', async () => {
    const got = await harvest({ 'pyproject.toml': '[tool.ruff]\nline-length = 100\n' });
    expect([...got.values()].filter((c) => c.evidence.some((e) => e.startsWith('pyproject.toml#')))).toEqual([]);
  });
});

describe('Cargo.toml', () => {
  it('names the crate and its dependencies from every dependency table', async () => {
    const got = await harvest({
      'Cargo.toml': [
        '[package]',
        'name = "Tidepool"',
        '',
        '[dependencies]',
        'serde = "1"',
        'tokio-stream = { version = "0.1" }',
        '',
        '[dev-dependencies]',
        'proptest = "1"',
        '',
        '[build-dependencies]',
        'prost-build = "0.12"',
        '',
      ].join('\n'),
    });
    expect(got.get('Tidepool')).toMatchObject({ category: 'product', evidence: ['Cargo.toml#package.name'] });
    expect(got.get('tokio-stream')).toMatchObject({ evidence: ['Cargo.toml#dependencies'] });
    expect(got.get('proptest')).toMatchObject({ evidence: ['Cargo.toml#dev-dependencies'] });
    expect(got.get('prost-build')).toMatchObject({ evidence: ['Cargo.toml#build-dependencies'] });
  });
});

describe('go.mod', () => {
  it('names the module by its last path segment, not its /vN suffix', async () => {
    const got = await harvest({ 'go.mod': 'module github.com/acme/Lanternfish/v2\n\ngo 1.22\n' });
    expect(got.get('Lanternfish')).toMatchObject({ category: 'product', evidence: ['go.mod#module'] });
    expect(got.has('v2')).toBe(false);
  });

  it('harvests required modules from blocks and single lines', async () => {
    const got = await harvest({
      'go.mod': [
        'module github.com/acme/app',
        '',
        'require github.com/spf13/cobra v1.8.0',
        '',
        'require (',
        '\tgithub.com/rs/zerolog v1.32.0',
        '\tgolang.org/x/sync v0.7.0 // indirect',
        '\tgithub.com/gorilla/websocket/v2 v2.0.1',
        ')',
        '',
      ].join('\n'),
    });
    expect(got.has('cobra')).toBe(true);
    expect(got.has('zerolog')).toBe(true);
    expect(got.has('websocket')).toBe(true);
    expect(got.has('v2')).toBe(false);
  });
});

// package.json has always refused a project literally named "server" or
// "app": it is not a proper noun, and as an always-included product its
// aliases would misfire on ordinary prose. Every manifest follows that rule.
describe('generic project names', () => {
  it.each([
    ['package.json', '{ "name": "server" }'],
    ['pyproject.toml', '[project]\nname = "server"\n'],
    ['Cargo.toml', '[package]\nname = "cli"\n'],
    ['go.mod', 'module github.com/acme/app\n'],
    ['go.mod', 'module github.com/acme/api/v3\n'],
  ])('%s does not propose the generic project name in %j', async (file, text) => {
    const got = await harvest({ [file]: text });
    expect([...got.values()].filter((c) => c.evidence.some((e) => e.startsWith(`${file}#`)))).toEqual([]);
  });

  it('still proposes a real project name from every manifest', async () => {
    const got = await harvest({
      'package.json': '{ "name": "@acme/heronwatch" }',
      'pyproject.toml': '[project]\nname = "quillwright"\n',
      'Cargo.toml': '[package]\nname = "ferrocart"\n',
      'go.mod': 'module github.com/acme/lanternfish\n',
    });
    for (const name of ['heronwatch', 'quillwright', 'ferrocart', 'lanternfish']) {
      expect(got.get(name)).toMatchObject({ category: 'product', source: 'harvest:package' });
    }
  });
});
