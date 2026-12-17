/**
 * suggestTerms must not mine new-term suggestions out of text that is not
 * speech: code spans, URLs, emails and file paths that a dictation transcript
 * carries along. The same name in a plain sentence is still suggested.
 */
import { describe, expect, it } from 'vitest';
import { suggestTerms } from '../src/core/index.js';
import type { Lexicon, VoiceHistoryEntry } from '../src/core/index.js';

const NOW = Date.parse('2026-09-19T12:00:00.000Z');
const lexicon: Lexicon = { version: 1, terms: [{ canonical: 'Vercel', aliases: [], hits: 1, createdAt: new Date(NOW).toISOString(), scope: 'global' }] };
const loaded = { merged: lexicon, global: { path: '/tmp/lexicon-suggest-spans/lexicon.yaml', scope: 'global' as const, lexicon, exists: true } };

function entry(raw: string): VoiceHistoryEntry {
  return { at: '2026-09-10T00:00:00.000Z', raw, output: raw, model: 'base.en', ms: { record: 1, transcribe: 2, normalize: 3 } };
}

async function newTerms(lines: string[]): Promise<string[]> {
  const out = await suggestTerms({ loaded, history: lines.map(entry), now: NOW });
  return out.filter((s) => s.kind === 'term').map((s) => s.canonical);
}

describe('suggestTerms ignores non-speech spans', () => {
  it('suggests a recurring name from plain sentences (control)', async () => {
    const lines = ['ask Zorblax Quimby about it', 'Zorblax Quimby replied', 'thanks Zorblax Quimby'];
    expect(await newTerms(lines)).toContain('Zorblax Quimby');
  });

  it.each([
    ['inline code', (n: string) => `run \`${n}\` again`],
    ['a URL', (n: string) => `open https://example.com/${n.replace(' ', '-')} now`],
    ['an email', (n: string) => `mail ${n.replace(' ', '.')}@example.com today`],
    ['a path', (n: string) => `edit src/${n.replace(' ', '/')}/index.ts`],
  ])('does not suggest a name that only appears inside %s', async (_label, wrap) => {
    const lines = [wrap('Zorblax Quimby'), wrap('Zorblax Quimby'), wrap('Zorblax Quimby')];
    expect(await newTerms(lines)).not.toContain('Zorblax Quimby');
    expect(await newTerms(lines)).not.toContain('Zorblax');
  });
});
