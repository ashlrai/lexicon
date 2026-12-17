/**
 * An `IO` that collects what a handler would have printed, so a test or an
 * in-process caller (setup's steps summarizing an installer's report, an MCP
 * tool reusing a CLI handler) reads the output back. `out` and `err` are
 * mutable fields rather than accessors because a step that caught an install
 * error appends its own line to `err`.
 *
 * Kept in its own leaf so `src/mcp/shared.ts` can re-export it without
 * pulling `io.ts`'s core import into the MCP bundle's static graph.
 */
import type { IO } from './args.js';

/** An `IO` sink plus the text written to it so far. */
export interface CapturedIO extends IO {
  /** Everything written to stdout so far. */
  out: string;
  /** Everything written to stderr so far. */
  err: string;
}

export function captureIO(): CapturedIO {
  const io: CapturedIO = {
    out: '',
    err: '',
    stdout(s) {
      io.out += s;
    },
    stderr(s) {
      io.err += s;
    },
  };
  return io;
}
