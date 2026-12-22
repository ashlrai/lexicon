/**
 * espanso match file (`matches:` YAML). `trigger` (or each of `triggers`) is
 * the alias, `replace` the canonical as espanso types it (`espansoRenders`).
 * Entries with `vars`, a `{{variable}}` in the body, `regex` triggers or
 * multi-line replacements are templates, not dictionary words: skipped.
 */
import { guardYamlImport } from './yaml-guard.js';
import { LineCounter, parseDocument, isSeq, isMap, isNode } from 'yaml';
import { INVALID_IMPORT_NEXT_STEP, WRONG_IMPORT_FORMAT_NEXT_STEP, isRecord, rowFor } from './shared.js';
import { actionableError, errorMessage } from '../../util/errors.js';
import type { RawImport } from './shared.js';
import { stripBom } from '../../util/text.js';
import { espansoRenders } from '../exporters/espanso.js';

/**
 * A `matches:` key that opens a list: nothing after the colon but a flow list
 * or a comment. A plain-text line for a term named "matches"
 * (`matches: maches, matchs`) is not an espanso file.
 */
export function looksLikeEspanso(content: string): boolean {
  return /^matches\s*:[ \t]*(?:\[|#|\r?$)/m.test(stripBom(content));
}

export function parseEspansoImport(content: string): RawImport {
  const text = stripBom(content);
  try {
    guardYamlImport(text);
  } catch (err) {
    throw actionableError(`espanso: invalid YAML (${errorMessage(err)})`, INVALID_IMPORT_NEXT_STEP);
  }
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter });
  if (doc.errors.length > 0) {
    throw actionableError(`espanso: invalid YAML (${doc.errors[0].message.split('\n')[0]})`, INVALID_IMPORT_NEXT_STEP);
  }
  const root = doc.contents;
  const matches = isMap(root) ? root.get('matches', true) : undefined;
  if (!isSeq(matches)) {
    throw actionableError('espanso: expected a top-level `matches:` list', WRONG_IMPORT_FORMAT_NEXT_STEP);
  }
  const out: RawImport = { rows: [], skipped: [] };
  matches.items.forEach((node, i) => {
    // Any node (a bare scalar item too) knows where it sits; a bare string in
    // the list is "not a mapping" at its own line, not an entry with no `replace`.
    const offset = isNode(node) && node.range ? node.range[0] : undefined;
    const line = offset === undefined ? i + 1 : lineCounter.linePos(offset).line;
    const entry: unknown = isMap(node) ? node.toJSON() : undefined;
    if (!isRecord(entry)) {
      out.skipped.push({ line, reason: 'match is not a mapping' });
      return;
    }
    if (entry.vars !== undefined) {
      out.skipped.push({ line, reason: 'match uses vars (template, not a word)' });
      return;
    }
    if (typeof entry.replace !== 'string') {
      out.skipped.push({ line, reason: 'match has no string `replace`' });
      return;
    }
    if (/[\r\n]/.test(entry.replace)) {
      out.skipped.push({ line, reason: 'multi-line replace (template, not a word)' });
      return;
    }
    // What espanso types for the body, not the body as written: `\\{\\{` is
    // its escape for `{{` (what `lexicon export espanso` writes for a name
    // holding one), and came back as part of the name.
    const canonical = espansoRenders(entry.replace);
    if (canonical === undefined) {
      out.skipped.push({ line, reason: 'replace injects a {{variable}} (template, not a word)' });
      return;
    }
    const triggers: string[] = [];
    // A trigger YAML read as something other than a string (`trigger: 42`,
    // `trigger: true`, `triggers: :x`) is a malformed entry, not a regex match.
    let nonString = false;
    if (typeof entry.trigger === 'string') triggers.push(entry.trigger);
    else if (entry.trigger !== undefined) nonString = true;
    if (Array.isArray(entry.triggers)) {
      for (const t of entry.triggers) {
        if (typeof t === 'string') triggers.push(t);
        else nonString = true;
      }
    } else if (entry.triggers !== undefined) {
      nonString = true;
    }
    if (triggers.length === 0) {
      const reason = nonString
        ? 'trigger is not a string (quote it in the YAML)'
        : entry.regex !== undefined
          ? 'match has no trigger (regex matches are skipped)'
          : 'match has no trigger';
      out.skipped.push({ line, reason });
      return;
    }
    // espanso triggers are often prefixed with ':' or ';' to avoid firing on
    // ordinary typing; those prefixes are not what STT writes.
    const aliases = triggers.map((t) => t.replace(/^[:;]+/, '')).filter((a) => a.trim());
    // `trigger: ":"` or `trigger: ""` leaves nothing STT could write; importing
    // the canonical alone would add a term the file never asked for, silently.
    if (aliases.length === 0) {
      out.skipped.push({ line, reason: 'trigger is empty once its ":" or ";" prefix is removed' });
      return;
    }
    const { row, skip } = rowFor(line, canonical, aliases);
    if (row) out.rows.push(row);
    if (skip) out.skipped.push(skip);
  });
  return out;
}
