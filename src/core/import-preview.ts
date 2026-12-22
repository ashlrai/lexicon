import { compareText } from './collate.js';
import { sha256Hex } from '../util/hash.js';
import { InputError } from '../util/errors.js';
import type { HarvestCandidate } from './types.js';

/** The complete candidate data shown to a user before import. */
export function importCandidatePreview(candidate: HarvestCandidate) {
  return {
    canonical: candidate.canonical,
    category: candidate.category,
    source: candidate.source,
    aliases: [...candidate.suggestedAliases],
    evidence: [...candidate.evidence],
    count: candidate.count,
  };
}

export function importCandidateId(candidate: HarvestCandidate): string {
  return sha256Hex(JSON.stringify(importCandidatePreview(candidate)));
}

/** Bind approval to the sources, destination and every previewed candidate. */
export function importPreviewDigest(sources: readonly string[], candidates: readonly HarvestCandidate[], destination: string): string {
  return sha256Hex(JSON.stringify({
    sources: [...new Set(sources)].sort(compareText), destination,
    candidates: candidates.map(importCandidatePreview),
  }));
}

/** Refuse unknown ids instead of silently importing all or a changed list. */
export function selectImportCandidates(candidates: readonly HarvestCandidate[], approvedIds: readonly string[]): HarvestCandidate[] {
  const byId = new Map(candidates.map((candidate) => [importCandidateId(candidate), candidate]));
  const selected: HarvestCandidate[] = [];
  const seen = new Set<string>();
  for (const id of approvedIds) {
    const candidate = byId.get(id);
    if (!candidate) {
      throw Object.assign(new InputError('approved candidate is absent from the preview; preview again before importing'), {
        nextStep:
          'nothing was imported: the id is not one this preview lists (the sources changed, or it was mistyped). Preview again with: lexicon import --guided --sources <list> --json, then pass ids from its candidates',
      });
    }
    if (seen.has(id)) continue;
    seen.add(id);
    selected.push(candidate);
  }
  return selected;
}
