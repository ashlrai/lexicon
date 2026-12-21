/**
 * `lexicon harvest` on manifests as people really write them: a Cargo.toml
 * with `[[bin]]` targets, workspace and per-platform dependency tables, a
 * pyproject.toml with a poetry source list, a package.json saved with a byte
 * order mark. Pins which names are proposed and where each is said to come
 * from, not how the manifest is read.
 */
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harvestRepo } from '../src/core/index.js';

let repo: string;
beforeEach(async () => {
  repo = path.join(await fs.mkdtemp(path.join(tmpdir(), 'lexicon-harvest-tables-')), 'kestrelworks');
  await fs.mkdir(repo);
});
afterEach(async () => {
  await fs.rm(path.dirname(repo), { recursive: true, force: true });
});

/** Every name harvest proposes from a manifest, mapped to its evidence line. */
async function fromManifests(files: Record<string, string>): Promise<Record<string, string>> {
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(repo, name)), { recursive: true });
    await fs.writeFile(path.join(repo, name), text);
  }
  const found = await harvestRepo(repo, { git: false, minCount: 1 });
  return Object.fromEntries(found.filter((c) => c.source === 'harvest:package').map((c) => [c.canonical, c.evidence.join(' | ')]));
}

describe('Cargo.toml', () => {
  // The keys of a `[[bin]]` or `[[example]]` target are settings, not crates.
  it('proposes the dependencies and none of the settings of the targets listed after them', async () => {
    const got = await fromManifests({
      'Cargo.toml': [
        '[package]',
        'name = "zephyrcast"',
        '',
        '[dependencies]',
        'axum = "0.7"',
        '',
        '[[bin]]',
        'name = "zc"',
        'required-features = ["tui"]',
        'bench = false',
        '',
        '[[example]]',
        'name = "demo"',
        'doctest = false',
        '',
      ].join('\n'),
    });
    expect(got).toEqual({ zephyrcast: 'Cargo.toml#package.name', axum: 'Cargo.toml#dependencies' });
  });

  it('reads a dependency written as its own table, and the workspace and per-platform tables', async () => {
    const got = await fromManifests({
      'Cargo.toml': [
        '[package]',
        'name = "zephyrcast"',
        '',
        '[dependencies.crossterm]',
        'version = "0.27"',
        'features = ["event-stream"]',
        '',
        '[dev-dependencies.insta]',
        'version = "1"',
        '',
        '[workspace.dependencies]',
        'ratatui = { version = "0.26" }',
        '',
        "[target.'cfg(unix)'.dependencies]",
        'rustix = "0.38"',
        '',
        '[target.x86_64-pc-windows-msvc.build-dependencies]',
        'winresource = "0.1"',
        '',
        '[features]',
        'default = ["fancyterm"]',
        '',
      ].join('\n'),
    });
    expect(got).toEqual({
      zephyrcast: 'Cargo.toml#package.name',
      crossterm: 'Cargo.toml#dependencies',
      insta: 'Cargo.toml#dev-dependencies',
      ratatui: 'Cargo.toml#workspace.dependencies',
      rustix: "Cargo.toml#target.'cfg(unix)'.dependencies",
      winresource: 'Cargo.toml#target.x86_64-pc-windows-msvc.build-dependencies',
    });
  });

  it('reads a table whose header carries a comment', async () => {
    const got = await fromManifests({
      'Cargo.toml': '[package] # the crate\nname = "zephyrcast"\n\n[dev-dependencies] # tests only\nproptest = "1"\n',
    });
    expect(got).toEqual({ zephyrcast: 'Cargo.toml#package.name', proptest: 'Cargo.toml#dev-dependencies' });
  });

  it('proposes each crate of a workspace under its own manifest', async () => {
    const got = await fromManifests({
      'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
      'crates/quillcore/Cargo.toml': '[package]\nname = "quillcore"\n\n[dependencies]\nmiette = "7"\n',
    });
    expect(got).toEqual({
      quillcore: path.join('crates', 'quillcore', 'Cargo.toml') + '#package.name',
      miette: path.join('crates', 'quillcore', 'Cargo.toml') + '#dependencies',
    });
  });
});

describe('pyproject.toml', () => {
  it('proposes the poetry dependencies and none of the keys of a source list after them', async () => {
    const got = await fromManifests({
      'pyproject.toml': [
        '[tool.poetry]',
        'name = "zephyrcast"',
        '',
        '[tool.poetry.dependencies]',
        'python = "^3.12"',
        'httpx = "^0.27"',
        '',
        '[[tool.poetry.source]]',
        'name = "internal"',
        'secondary = true',
        'priority = "supplemental"',
        '',
      ].join('\n'),
    });
    expect(got).toEqual({ zephyrcast: 'pyproject.toml#project.name', httpx: 'pyproject.toml#tool.poetry.dependencies' });
  });

  it('reads a file saved with Windows line endings', async () => {
    const got = await fromManifests({
      'pyproject.toml': '[project]\r\nname = "zephyrcast"\r\ndependencies = [\r\n  "httpx>=0.27",\r\n  "Pillow[avif]; python_version > \'3.9\'",\r\n]\r\n',
    });
    expect(got).toEqual({
      zephyrcast: 'pyproject.toml#project.name',
      httpx: 'pyproject.toml#project.dependencies',
      Pillow: 'pyproject.toml#project.dependencies',
    });
  });
});

describe('a manifest saved with a byte order mark', () => {
  const BOM = '\uFEFF';

  it('package.json still gives its name and dependencies', async () => {
    const got = await fromManifests({
      'package.json': BOM + JSON.stringify({ name: '@kestrel/zephyrcast', dependencies: { fastify: '^4' }, peerDependencies: { zustand: '^4' } }),
    });
    expect(got).toEqual({
      zephyrcast: 'package.json#name',
      kestrel: 'package.json#name (@kestrel/zephyrcast)',
      fastify: 'package.json#dependencies',
      zustand: 'package.json#peerDependencies',
    });
  });

  it('Cargo.toml and go.mod still give theirs', async () => {
    const got = await fromManifests({
      'Cargo.toml': `${BOM}[package]\nname = "zephyrcast"\n`,
      'svc/go.mod': `${BOM}module github.com/kestrel/quillgate/v2\n\nrequire (\n\tgithub.com/spf13/cobra v1.8.0\n)\n`,
    });
    expect(got).toEqual({
      zephyrcast: 'Cargo.toml#package.name',
      quillgate: path.join('svc', 'go.mod') + '#module',
      cobra: path.join('svc', 'go.mod') + '#require',
    });
  });
});
