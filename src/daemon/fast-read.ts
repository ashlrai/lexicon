/**
 * The argv check that decides whether `lexicon <args>` may be answered by the
 * resident expander instead of a full CLI run. Dependency-free on purpose:
 * src/cli/index.ts imports it on every invocation, before it knows whether
 * the fast path applies, so anything this module imported would be paid by
 * every command, fast or not.
 */

/** Only commands without stdin, interactive input or intentional writes. */
export function isFastRead(argv: readonly string[]): boolean {
  // The direct CLI owns debug output, so neither process can inherit the
  // other's stack trace settings.
  return process.env.LEXICON_DEBUG !== '1' && ['list', 'ls', 'stats', 'path', 'export'].includes(argv[0]) &&
    !argv.some((a) => ['--help', '-h', '--version', '-V', '--out', '--debug'].includes(a) || a.startsWith('--out='));
}
