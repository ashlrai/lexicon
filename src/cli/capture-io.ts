/**
 * An `IO` sink that accumulates what a handler printed, so a caller can read
 * it back: `stdout` appends to `out`, `stderr` to `err`. `out` and `err` are
 * plain mutable fields, not accessors, so a caller can also append its own
 * text (the setup steps annotate a failure onto the captured stderr).
 *
 * Leaf module like ./lexicon-edit-hint.ts: the MCP shared layer imports it,
 * and its only import is a type, so it adds no runtime edge to the plugin
 * bundle. This used to be three copies: `captureIO` in setup/detect.ts,
 * `bufferIO` in mcp/shared.ts and `makeIO` in tests/helpers.ts.
 */
import type { IO } from './args.js';

export function captureIO(): IO & { out: string; err: string } {
  const sink = {
    out: '',
    err: '',
    stdout(s: string) {
      sink.out += s;
    },
    stderr(s: string) {
      sink.err += s;
    },
  };
  return sink;
}
