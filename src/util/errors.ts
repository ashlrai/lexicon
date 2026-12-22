/**
 * Error inspection helpers shared by every layer (core, CLI, MCP, serve).
 * Dependency-free on purpose: `src/util/` is the bottom of the import graph,
 * so anything may import from it and nothing here may import back.
 */

/** The human-readable text of a thrown value, whether or not it is an Error. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The Node system error code of a thrown value (`ENOENT`, `EEXIST`, `EPERM`),
 * or undefined when it carries none. Safe on anything thrown, `null` included.
 */
export function errorCode(err: unknown): string | undefined {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : undefined;
}

/** Plain wording for the codes a failed network request carries. */
const NETWORK_REASONS: Readonly<Record<string, string>> = {
  ECONNREFUSED: 'connection refused (nothing is listening at that address)',
  ECONNRESET: 'connection reset by the server',
  ENOTFOUND: 'the host name did not resolve',
  EAI_AGAIN: 'the host name did not resolve (DNS did not answer)',
  ETIMEDOUT: 'the connection timed out',
  UND_ERR_CONNECT_TIMEOUT: 'the connection timed out',
  EHOSTUNREACH: 'the host is unreachable',
  ENETUNREACH: 'the network is unreachable',
  CERT_HAS_EXPIRED: 'the server certificate has expired',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'the server certificate is self-signed',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'the server certificate could not be verified',
  ERR_TLS_CERT_ALTNAME_INVALID: 'the server certificate is for a different host name',
};

/**
 * Why a network request failed, in words. Node's fetch throws a bare
 * `TypeError: fetch failed` and keeps the real reason (`ECONNREFUSED`,
 * `ENOTFOUND`, a bad certificate) on `err.cause`; a timeout from
 * `AbortSignal.timeout` is a `TimeoutError`. Falls back to the error's own
 * message, so an error with no known cause reads as it did.
 */
export function networkErrorReason(err: unknown): string {
  if (err instanceof Error && err.name === 'TimeoutError') return 'no answer before the request timed out';
  let cause: unknown = err instanceof Error ? err.cause : undefined;
  for (let depth = 0; cause !== undefined && depth < 4; depth += 1) {
    const code = errorCode(cause);
    if (code !== undefined && Object.hasOwn(NETWORK_REASONS, code)) return `${NETWORK_REASONS[code]} (${code})`;
    // Dual-stack connects fail as an AggregateError whose members hold the codes.
    const members = (cause as { errors?: unknown } | null)?.errors;
    cause = Array.isArray(members) && members.length > 0 ? members[0] : cause instanceof Error ? cause.cause : undefined;
  }
  // No known code, but the cause says why (`bad port`, a certificate error
  // outside the table): `fetch failed` alone named no reason at all.
  const reason = err instanceof Error && err.cause instanceof Error ? err.cause.message.trim() : '';
  const own = errorMessage(err);
  return reason && reason !== own ? `${own} (${reason})` : own;
}

/** True when `err` is a Node "no such file or directory" system error. */
export function isEnoent(err: unknown): boolean {
  return errorCode(err) === 'ENOENT';
}

/**
 * An error caused by what the caller asked for (an empty canonical, heard and
 * meant the same, a term the schema rejects), as opposed to the state of the
 * machine (a broken lexicon file, a lock that never freed, a permission
 * error). The local API answers the first with 400 and everything else with
 * 500; the CLI and MCP server only ever show the message, which is unchanged.
 */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InputError';
  }
}

/** True for an `InputError`. Duck-typed by name, like `isProjectTrustError`, so it holds across a mocked core. */
export function isInputError(err: unknown): boolean {
  return err instanceof Error && err.name === 'InputError';
}

/**
 * An Error that carries what to do about it. The CLI prints `nextStep` on a
 * second `lexicon:` line and as the `nextStep` of its `--json` failure
 * document; every other surface shows the message alone, as before. For core
 * errors, which cannot import the CLI's `CliRefusal`.
 */
export function actionableError(message: string, nextStep: string): Error & { nextStep: string } {
  return Object.assign(new Error(message), { nextStep });
}

/** The `nextStep` a thrown value carries, if any. Duck-typed, so it holds across a mocked core. */
export function nextStepOf(err: unknown): string | undefined {
  const step = err instanceof Error ? (err as { nextStep?: unknown }).nextStep : undefined;
  return typeof step === 'string' && step !== '' ? step : undefined;
}

/**
 * The last-resort `nextStep` for an error nothing more specific claims: an
 * unexpected failure, not a refused input. It says how to see the stack
 * (`--debug`, which is on by request only) and where to report. Undefined for
 * an `InputError`, a `CliRefusal` or a `TrustRegistryUnreadableError`: those
 * name something the user did or a file the user can fix, and their messages
 * already carry the step.
 */
export const UNEXPECTED_ERROR_NEXT_STEP =
  'this may be a bug in lexicon: run the command again with --debug to print the stack trace, and report it at https://github.com/ashlrai/lexicon/issues';

/** See `UNEXPECTED_ERROR_NEXT_STEP`. Names are duck-typed like `isInputError`, so it holds across a mocked layer. */
export function unexpectedErrorHint(err: unknown): string | undefined {
  if (isInputError(err)) return undefined;
  if (err instanceof Error && (err.name === 'CliRefusal' || err.name === 'TrustRegistryUnreadableError')) return undefined;
  return UNEXPECTED_ERROR_NEXT_STEP;
}
