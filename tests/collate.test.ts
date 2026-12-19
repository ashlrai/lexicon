/**
 * The learning pipeline orders text the same way whatever the user's locale.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { compareText } from '../src/core/collate.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('compareText', () => {
  it('is a fixed collation, then code units', () => {
    expect(['Zeta', 'Äpple', 'apple'].sort(compareText)).toEqual(['apple', 'Äpple', 'Zeta']);
    expect(compareText('Café', 'Café')).not.toBe(0);
  });

  // compareText answers printable ASCII itself (building an Intl.Collator
  // loads ICU's collation data, 6 to 8 ms of every SessionStart hook). These
  // hold that shortcut to the collator's own answer.
  describe('printable ASCII without the collator', () => {
    const en = new Intl.Collator('en');
    const reference = (a: string, b: string): number => Math.sign(en.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0));
    const printable = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));

    it('orders every pair of printable ASCII characters as the collator does, alone and inside a word', () => {
      for (const x of printable) {
        for (const y of printable) {
          expect(Math.sign(compareText(x, y)), JSON.stringify([x, y])).toBe(reference(x, y));
          expect(Math.sign(compareText(`a${x}b`, `a${y}b`)), JSON.stringify([`a${x}b`, `a${y}b`])).toBe(reference(`a${x}b`, `a${y}b`));
          expect(Math.sign(compareText(`a${x}`, `a${y}c`)), JSON.stringify([`a${x}`, `a${y}c`])).toBe(reference(`a${x}`, `a${y}c`));
        }
      }
    });

    it('orders random strings as the collator does: case, prefixes, punctuation, digits, and the strings it leaves to the collator', () => {
      // Deterministic, so a failure names the same pair on every run.
      let seed = 20261218;
      const rand = (n: number): number => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        // The high bits: an LCG's low bits repeat every few draws.
        return Math.floor((seed / 0x80000000) * n);
      };
      // Small alphabets force shared prefixes and case-only differences; the
      // last one mixes in characters the shortcut must hand to the collator.
      const alphabets = ['abAB', 'aAbB .-_1', printable.join(''), 'abäÄé\tZz \u{1f600}'];
      const word = (alphabet: string): string => Array.from({ length: rand(7) }, () => alphabet[rand(alphabet.length)]).join('');
      for (let i = 0; i < 40_000; i++) {
        const alphabet = alphabets[rand(alphabets.length)]!;
        const a = word(alphabet);
        const b = rand(4) === 0 ? a + word(alphabet) : word(alphabet);
        expect(Math.sign(compareText(a, b)), JSON.stringify([a, b])).toBe(reference(a, b));
        expect(Math.sign(compareText(b, a)), JSON.stringify([b, a])).toBe(reference(b, a));
      }
    });

    it('sorts real canonicals as the collator does', () => {
      const canonicals = ['ashlr-md', 'Ashlr.AI', 'Ashlr', 'ashlrcode', 'Ashlr Verse', 'Claude Code', 'Claude', 'xAI', 'Otter.ai', 'OpenAI', 'Auth0', 'C++', 'C#', 'gRPC', 'GraphQL', '11 Labs', 'ElevenLabs', 'k8s', 'K8s', 'node.js', 'Node.js', 'Next.js', 'tRPC', '.NET', '@ashlr/lexicon', 'a_b', 'a-b', 'a b', 'ab'];
      expect([...canonicals].sort(compareText)).toEqual([...canonicals].sort((a, b) => reference(a, b)));
    });

    it('builds no Intl.Collator until a pair holds something past printable ASCII', async () => {
      vi.resetModules();
      const fresh = await import('../src/core/collate.js');
      const built = vi.spyOn(Intl, 'Collator');
      try {
        expect(['Zeta', 'apple', 'Ashlr.AI', 'ashlr-md', 'Claude Code'].sort(fresh.compareText)).toEqual(['apple', 'ashlr-md', 'Ashlr.AI', 'Claude Code', 'Zeta']);
        expect(built).not.toHaveBeenCalled();
        expect(fresh.compareText('Äpple', 'Zeta')).toBeLessThan(0);
        expect(fresh.compareText('tab\there', 'tabhere')).not.toBe(0);
        expect(built).toHaveBeenCalledTimes(1);
      } finally {
        built.mockRestore();
      }
    });
  });

  // Catches: stats, suggest_canonical, harvest and suggest_terms broke ties
  // with localeCompare and no locale, so under LC_ALL=sv_SE.UTF-8 `Äpple`
  // sorted after `Zeta` and the same lexicon listed in another order.
  it('stats, suggestCanonicalFor and merged import candidates order ties the same under a Swedish locale', () => {
    const script = [
      "const core = await import('./src/core/index.ts');",
      "const terms = [{ canonical: 'Zeta', aliases: ['Zeda'], hits: 3 }, { canonical: 'Äpple', aliases: ['Zeda'], hits: 3 }];",
      "const lexicon = { version: 1, terms };",
      "const loaded = { merged: lexicon, global: { path: 'g', scope: 'global', lexicon, exists: true } };",
      "const top = core.computeStats(loaded).topTerms.map((t) => t.canonical);",
      "const near = core.suggestCanonicalFor('Zeda', lexicon).map((s) => s.term.canonical);",
      // Import candidates with equal counts broke the tie with a bare localeCompare.
      "const cand = (canonical) => ({ canonical, category: 'person', source: 'import:git', evidence: [], count: 2, suggestedAliases: [] });",
      "const merged = core.mergeCandidates([cand('Zeta'), cand('Äpple')]).map((c) => c.canonical);",
      'console.log(JSON.stringify({ top, near, merged }));',
    ].join('\n');
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: repoRoot,
      env: { ...process.env, LC_ALL: 'sv_SE.UTF-8', LANG: 'sv_SE.UTF-8' },
      encoding: 'utf8',
    });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout.trim())).toEqual({ top: ['Äpple', 'Zeta'], near: ['Äpple', 'Zeta'], merged: ['Äpple', 'Zeta'] });
  }, 30_000);

  // Catches: the trust list, the registry index and registry search sorted
  // with localeCompare and no locale, so under LC_ALL=lt_LT.UTF-8 (where `y`
  // sorts before `j`) or sv_SE (`Ä` after `Z`) the same files and packs
  // listed in another order.
  it('trust list, registry index and registry search order the same under Lithuanian and Swedish locales', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'lexicon-collate-'));
    try {
      const lexiconPath = path.join(dir, 'lexicon.yaml');
      const zeta = path.join(dir, 'Zeta', '.lexicon.yaml');
      const apple = path.join(dir, 'Äpple', '.lexicon.yaml');
      const entry = { sha256: '0'.repeat(64), trustedAt: '2026-01-01T00:00:00.000Z' };
      writeFileSync(path.join(dir, 'trust.json'), JSON.stringify({ version: 1, trusted: { [zeta]: entry, [apple]: entry } }));
      const pack = (name: string): string => `  - { author: acme, name: ${name}, title: ${name}, terms: 1, aliases: 0, checksum: ${'a'.repeat(64)}, url: ${name}.yaml }`;
      const indexPath = path.join(dir, 'index.yaml');
      writeFileSync(indexPath, ['version: 1', 'packs:', pack('yak'), pack('jam')].join('\n') + '\n');
      const script = [
        "const core = await import('./src/core/index.ts');",
        `const trusted = (await core.listTrusted({ globalPath: ${JSON.stringify(lexiconPath)} })).map((e) => e.path);`,
        `const { index } = await core.loadRegistryIndex(${JSON.stringify(indexPath)});`,
        'const refs = index.packs.map((p) => p.ref);',
        "const found = core.searchRegistryIndex(index, 'acme').map((p) => p.ref);",
        'console.log(JSON.stringify({ trusted, refs, found }));',
      ].join('\n');
      const expected = { trusted: [apple, zeta], refs: ['acme/jam', 'acme/yak'], found: ['acme/jam', 'acme/yak'] };
      for (const locale of ['lt_LT.UTF-8', 'sv_SE.UTF-8']) {
        const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
          cwd: repoRoot,
          env: { ...process.env, LC_ALL: locale, LANG: locale },
          encoding: 'utf8',
        });
        expect(run.status, run.stderr).toBe(0);
        expect(JSON.parse(run.stdout.trim()), locale).toEqual(expected);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
