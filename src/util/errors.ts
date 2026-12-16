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
