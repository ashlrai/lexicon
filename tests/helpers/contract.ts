/**
 * docs/CONTRACT.md as the suites read it. The schema limit tests each parsed
 * the LIMITS line with their own copy of the same regex (some over the whole
 * file, some over the schema section); this is the one reader.
 */
import { readFileSync } from 'node:fs';

export const contract = readFileSync(new URL('../../docs/CONTRACT.md', import.meta.url), 'utf8');

/** The text under a heading line (`## src/core/schema.ts`, `### ...`), up to the next `## ` one; undefined when the heading is gone. */
export function contractSection(heading: string): string | undefined {
  return contract.split(`${heading}\n`)[1]?.split('\n## ')[0];
}

/** How the LIMITS line of the `src/core/schema.ts` section words each limit. */
const LIMIT_PATTERNS = {
  word: /`word` (\d+) \(canonical, alias\)/,
  text: /`text` (\d+) \(notes, phonetic\)/,
  aliases: /`aliases` (\d+) \(aliases and `never` per term\)/,
  terms: /`terms` (\d+)/,
} as const;

/**
 * A schema limit as the contract publishes it, read back out of the doc so a
 * change to either the doc or `LIMITS` fails the test that compares them.
 * Throws when the doc no longer states the limit in the expected words.
 */
export function contractLimit(name: keyof typeof LIMIT_PATTERNS): number {
  const match = contractSection('## src/core/schema.ts')?.match(LIMIT_PATTERNS[name]);
  if (!match) throw new Error(`docs/CONTRACT.md no longer documents the \`${name}\` limit in its src/core/schema.ts section`);
  return Number(match[1]);
}

/** The first line of the contract holding `marker` (a signature, usually), or '' when none does. */
export function contractLine(marker: string): string {
  return contract.split('\n').find((line) => line.includes(marker)) ?? '';
}
