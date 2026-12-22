/**
 * `lexicon stats`: report how the lexicon is used. Its own module so the
 * command does not load `learn.ts`, the matcher and the suggester (about a
 * third of the modules `lexicon stats` evaluated at startup).
 * Handlers are exported for tests; registerLearnCommands() in program.ts only wires commander.
 */
import { compareText } from '../core/collate.js';
import { emptyStatsNote } from '../core/notes.js';
import { computeStats } from '../core/stats.js';
import type { LexiconStats } from '../core/stats.js';
import { loadLexicon } from '../core/store.js';
import { fail, jsonOk, plural, renderTable, resolveCwd, safe, skippedProjectJson, warnSkippedProject } from './io.js';
import type { CommonOptions, IO } from './io.js';
import { printJson } from './args.js';

export interface StatsOptions extends CommonOptions {
  json?: boolean;
}

export function renderStats(stats: LexiconStats, note?: string): string {
  const out: string[] = [];
  out.push(`terms: ${stats.termCount}   aliases: ${stats.aliasCount}   hits: ${stats.totalHits}`);
  if (note) out.push(safe(note));
  const categories = Object.entries(stats.byCategory)
    .sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]))
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');
  const sources = Object.entries(stats.bySource)
    .sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]))
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');
  if (categories) out.push(`by category: ${categories}`);
  if (sources) out.push(`by source: ${sources}`);
  out.push('');

  out.push('top terms');
  if (stats.topTerms.length === 0) {
    // `lexicon normalize` is a filter and counts nothing, so naming it sent a
    // user who tried it to a stats report that never moved.
    out.push('  (no hits yet. They are counted when the prompt hook, the MCP server, lexicon voice, the clipboard daemon or lexicon serve fixes something; lexicon normalize does not count)');
  } else {
    out.push(
      renderTable(
        stats.topTerms.map((t) => [t.canonical, String(t.hits)]),
        ['canonical', 'hits'],
      ).trimEnd(),
    );
  }
  out.push('');

  out.push(`never hit (${stats.neverHitCount})`);
  const more = stats.neverHitCount - stats.neverHit.length;
  // Each name made safe on its own: the joined list went through the
  // 200-character display cap, so 20 longer names were cut off mid-list with
  // an ellipsis and `and N more` then undercounted what was not shown.
  out.push(stats.neverHit.length > 0 ? `  ${stats.neverHit.map(safe).join(', ')}${more > 0 ? `, and ${more} more` : ''}` : '  (none)');
  out.push('');

  out.push('files');
  out.push(
    renderTable(stats.files.map((f) => [f.scope, f.path, plural(f.terms, 'term')]), undefined, { pathColumns: [1] }).trimEnd(),
  );
  return `${out.join('\n')}\n`;
}

export async function runStats(opts: StatsOptions, io: IO): Promise<number> {
  const cwd = resolveCwd(opts);
  try {
    const loaded = await loadLexicon({ cwd, parseSkipped: false });
    // The counts leave a skipped project file out; say so, as lexicon_stats does.
    warnSkippedProject(loaded, io);
    const stats = computeStats(loaded);
    const empty = emptyStatsNote(loaded);
    if (opts.json) {
      printJson(io, jsonOk({ schemaVersion: 1, ...stats, ...skippedProjectJson(loaded), ...(empty ? { note: empty } : {}) }));
    } else {
      io.stdout(renderStats(stats, empty));
    }
    return 0;
  } catch (err) {
    return fail(io, err, opts.json);
  }
}
