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
import { stripBom, yamlErrorLine } from '../../util/text.js';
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
    throw actionableError(`json: invalid JSON/YAML (${yamlErrorLine(err, content)}${errorMessage(err)})`, INVALID_IMPORT_NEXT_STEP);
  }
  let lexicon: ReturnType<typeof parseLexicon>;
  try {
    lexicon = parseLexicon(raw);
  } catch (err) {
    // Same message as before (the fields the schema rejects), plus what the format is.
    throw actionableError(
      errorMessage(err),
      'a json import is a lexicon document, { "version": 1, "terms": [{ "canonical": "Ashlr.AI", "aliases": ["Ashler"] }] }: fix the fields listed, or leave the format out so lexicon detects it: lexicon import <file> --dry-run',
    );
  }
  const rows = lexicon.terms.map((t, i) => {
    const { scope: _scope, createdAt: _createdAt, hits: _hits, ...rest } = t;
    const term: Term = { ...rest };
    return { line: i + 1, term };
  });
  return { rows, skipped: [] };
}
