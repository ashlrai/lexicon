/**
 * Our own lexicon file (`lexicon export json`, or a `.lexicon.yaml` — JSON is
 * YAML, so both parse). Validated with parseLexicon. Bookkeeping fields
 * (scope, createdAt, hits) are dropped: the destination store owns those.
 */
import { parse as parseYaml } from 'yaml';
import { guardYamlImport } from './yaml-guard.js';
import { parseLexicon } from '../schema.js';
import type { Term } from '../types.js';
import { INVALID_IMPORT_NEXT_STEP, isRecord } from './shared.js';
import type { RawImport } from './shared.js';
import { stripBom } from '../../util/text.js';
import { actionableError, errorMessage } from '../../util/errors.js';

export function looksLikeLexiconJson(value: unknown): boolean {
  return isRecord(value) && (Array.isArray(value.terms) || 'version' in value);
}

export function parseJsonImport(content: string): RawImport {
  let raw: unknown;
  try {
    guardYamlImport(content);
    raw = parseYaml(stripBom(content), { prettyErrors: false }); // see readLexiconFile
  } catch (err) {
    throw actionableError(`json: invalid JSON/YAML (${errorMessage(err)})`, INVALID_IMPORT_NEXT_STEP);
  }
  const lexicon = parseLexicon(raw);
  const rows = lexicon.terms.map((t, i) => {
    const { scope: _scope, createdAt: _createdAt, hits: _hits, ...rest } = t;
    const term: Term = { ...rest };
    return { line: i + 1, term };
  });
  return { rows, skipped: [] };
}
