import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { TERM_CATEGORIES } from '../src/core/types.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DASH = /[\u2013\u2014]/;

function readText(rel: string): string {
  return readFileSync(path.join(ROOT, rel), 'utf8');
}

function readJson<T>(rel: string): T {
  return JSON.parse(readText(rel)) as T;
}

interface IssueFormField {
  type?: string;
  id?: string;
  attributes?: {
    options?: string[];
  };
}

interface IssueForm {
  name?: string;
  description?: string;
  body?: IssueFormField[];
}

interface IssueConfig {
  contact_links?: Array<{
    name?: string;
    url?: string;
    about?: string;
  }>;
}

describe('contributor hygiene', () => {
  it('declares MIT consistently across LICENSE, manifests, formula and README', () => {
    expect(readText('LICENSE').trimStart()).toMatch(/^MIT License\b/);
    expect(readJson<{ license?: string }>('package.json').license).toBe('MIT');
    expect(readJson<{ license?: string }>('web/package.json').license).toBe('MIT');
    const market = readJson<{ plugins: Array<{ name: string; license?: string }> }>('.claude-plugin/marketplace.json');
    expect(market.plugins.find((p) => p.name === 'lexicon')?.license).toBe('MIT');
    expect(readText('packaging/homebrew/lexicon.rb')).toMatch(/^\s*license\s+"MIT"\s*$/m);
    expect(readText('README.md')).toContain('[MIT License](LICENSE)');
  });

  it('keeps issue templates valid YAML and synced with categories, packs and security contact', () => {
    const bugText = readText('.github/ISSUE_TEMPLATE/bug_report.yml');
    const termText = readText('.github/ISSUE_TEMPLATE/misheard_term.yml');
    const configText = readText('.github/ISSUE_TEMPLATE/config.yml');
    expect(DASH.test(bugText)).toBe(false);
    expect(DASH.test(termText)).toBe(false);
    expect(DASH.test(configText)).toBe(false);

    const bugForm = parseYaml(bugText) as IssueForm;
    expect(bugForm.name?.trim().length).toBeGreaterThan(0);
    expect(bugForm.description?.trim().length).toBeGreaterThan(0);
    expect(Array.isArray(bugForm.body) && bugForm.body.length > 0).toBe(true);

    const termForm = parseYaml(termText) as IssueForm;
    expect(termForm.name?.trim().length).toBeGreaterThan(0);
    expect(termForm.description?.trim().length).toBeGreaterThan(0);
    const categoryOptions = termForm.body?.find((f) => f.id === 'category')?.attributes?.options ?? [];
    expect(categoryOptions).toEqual([...TERM_CATEGORIES]);

    const packOptions = new Set(termForm.body?.find((f) => f.id === 'pack')?.attributes?.options ?? []);
    const shippedPacks = readdirSync(path.join(ROOT, 'packs'))
      .filter((f) => f.endsWith('.yaml'))
      .map((f) => f.replace(/\.yaml$/, ''))
      .sort();
    expect(shippedPacks.length).toBeGreaterThan(0);
    for (const pack of shippedPacks) {
      expect(packOptions.has(pack), `misheard_term.yml pack dropdown missing "${pack}"`).toBe(true);
    }

    const config = parseYaml(configText) as IssueConfig;
    const urls = (config.contact_links ?? []).map((link) => link.url ?? '');
    expect(urls).toContain('https://github.com/ashlrai/lexicon/discussions');
    const securityEmail = /Email\s+([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+)/.exec(readText('SECURITY.md'))?.[1];
    expect(securityEmail).toBeDefined();
    expect(urls).toContain(`mailto:${securityEmail}`);
  });

  it('keeps PULL_REQUEST_TEMPLATE.md aligned with local CI Gate and style rules', () => {
    const template = readText('.github/PULL_REQUEST_TEMPLATE.md');
    expect(DASH.test(template)).toBe(false);
    expect(template).toContain('CONTRIBUTING.md');
    expect(template).toContain('npm run typecheck');
    expect(template).toContain('npm run build');
    expect(template).toContain('npm run check:crypto');
    expect(template).toContain('tests/upstream-redaction.test.ts');
    expect(template).toContain('Agent used:');
  });

  it('keeps SECURITY.md supported minor version aligned with package.json', () => {
    const { version } = readJson<{ version: string }>('package.json');
    const minor = /^(\d+\.\d+)\.\d+/.exec(version)?.[1];
    expect(minor).toBeDefined();
    expect(readText('SECURITY.md')).toContain(`| ${minor}.x | yes |`);
  });

  it('keeps CONTRIBUTING.md scripts and paths grounded in package.json and scripts/', () => {
    const contributing = readText('CONTRIBUTING.md');
    const pkg = readJson<{ scripts: Record<string, string> }>('package.json');
    expect(DASH.test(contributing)).toBe(false);
    expect(contributing).toContain('bash scripts/setup.sh');
    expect(contributing).toContain('powershell -File scripts/setup.ps1');
    expect(contributing).toContain('node scripts/setup.mjs');
    expect(contributing).toContain('npm ci --ignore-scripts');
    expect(contributing).toContain('npm run build:bundle');
    expect(contributing).toContain('npm run smoke');
    expect(contributing).toContain('tests/contrib-hygiene.test.ts');
    expect(contributing).toContain('npm run typecheck');
    expect(contributing).toContain('npm run build');
    expect(contributing).toContain('npm run check:crypto');
    expect(contributing).toContain('npx vitest run tests/upstream-redaction.test.ts');

    const referencedScripts = [...new Set([...contributing.matchAll(/\bnpm run ([a-z0-9:-]+)/g)].map((m) => m[1]))];
    expect(referencedScripts.length).toBeGreaterThanOrEqual(10);
    for (const name of referencedScripts) {
      expect(Object.hasOwn(pkg.scripts, name), `CONTRIBUTING.md references missing npm script "${name}"`).toBe(true);
    }

    const referencedFiles = [...new Set([...contributing.matchAll(/\bscripts\/[A-Za-z0-9_./-]+\.(?:mjs|ts|sh|ps1)\b/g)].map((m) => m[0]))];
    expect(referencedFiles.length).toBeGreaterThanOrEqual(4);
    for (const rel of referencedFiles) {
      expect(existsSync(path.join(ROOT, rel)), `CONTRIBUTING.md references missing script "${rel}"`).toBe(true);
    }
  });

  it('keeps .gitignore deduplicated and tracks no build outputs or evidence files', () => {
    const lines = readText('.gitignore')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'));
    const duplicates = lines.filter((line, i) => lines.indexOf(line) !== i);
    expect(duplicates).toEqual([]);
    for (const required of ['dist/', 'site/dist/', 'extension/dist/', 'extension/dist-firefox/', 'coverage/']) {
      expect(lines).toContain(required);
    }

    if (existsSync(path.join(ROOT, '.git'))) {
      const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
        .split(/\r?\n/)
        .filter(Boolean);
      const forbidden = tracked.filter((file) =>
        /^(?:dist|site\/dist|extension\/dist|extension\/dist-firefox|web\/\.next|web\/lib\/generated|coverage|\.bridge-evidence)\//.test(file) ||
        /^(?:RESULT\.md|BRIDGE_NOTES\.md)$/.test(file) ||
        /\.tsbuildinfo$/.test(file),
      );
      expect(forbidden).toEqual([]);
    }
  });
});
