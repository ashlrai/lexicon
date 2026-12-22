/**
 * The built-in example lexicon and the empty check, apart from demo.ts so
 * `lexicon path`, `list` and `remove` can read them without loading the
 * normalizer and the alias suggester demo.ts needs for the demonstration.
 */
import type { Lexicon } from './types.js';

/**
 * A miniature of examples/lexicon.example.yaml: enough terms to show a
 * correction, every alias a transcription a real STT engine produces. Used
 * only when the user has no terms of their own yet, and always announced as
 * an example -- it is never written to a file and never merged into a real
 * lexicon.
 */
export const DEMO_LEXICON: Lexicon = {
  version: 1,
  terms: [
    {
      canonical: 'Ashlr.AI',
      aliases: ['Ashler', 'Ashlar', 'Ashler AI', 'Ashley our AI'],
      phonetic: 'ASH-ler',
      category: 'brand',
      notes: 'Example term. Never write "Ashlar" (that is a masonry term).',
    },
    {
      canonical: 'Kubernetes',
      aliases: ["Cooper Nettie's", 'cube or netties'],
      phonetic: 'koo-ber-NET-eez',
      category: 'product',
    },
    {
      canonical: 'PostgreSQL',
      aliases: ['postgres sequel', 'post gress', 'post gres'],
      phonetic: 'POST-gress',
      category: 'product',
    },
    {
      canonical: 'Pydantic',
      aliases: ['pie dentic', 'pie dantic'],
      phonetic: 'pie-DAN-tick',
      category: 'product',
    },
    {
      canonical: 'SaaS',
      aliases: ['sass'],
      category: 'acronym',
      never: ['sauce'],
    },
    {
      canonical: 'Hetzner',
      aliases: ['head sner', 'hetsner'],
      phonetic: 'HETS-ner',
      category: 'brand',
      notes: 'Hosting provider.',
    },
  ],
};

/** True when the lexicon has nothing the matcher could ever fire on. */
export function isEmptyLexicon(lexicon: Pick<Lexicon, 'terms'>): boolean {
  return lexicon.terms.length === 0;
}
