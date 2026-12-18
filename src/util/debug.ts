/**
 * The debug flag every entry point (CLI, MCP server, voice) honors. In
 * src/util/ rather than cli/io.ts so a process that must not load the core
 * (the MCP server's fatal handler) can ask it too. Dependency-free, like
 * the rest of src/util/.
 */

/** True under the global `--debug` flag or `LEXICON_DEBUG=1`. */
export function debugRequested(argv: readonly string[] = process.argv, env: NodeJS.ProcessEnv = process.env): boolean {
  const end = argv.indexOf('--', 2);
  return env.LEXICON_DEBUG === '1' || argv.slice(2, end === -1 ? undefined : end).includes('--debug');
}
