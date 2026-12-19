/**
 * Node builtins that are loaded on first use rather than at import.
 *
 * The prompt hook imports the whole core API on every prompt, so a static
 * `import ... from 'node:crypto'` anywhere in that graph costs every prompt
 * the module's load (about 4 ms for `node:crypto`, 1 to 2 ms for
 * `node:child_process`, which also pulls in `net`, `dgram` and streams), even
 * though an ordinary prompt never hashes, locks or runs git. These getters
 * load the module synchronously the first time a caller actually needs it,
 * so sync helpers such as `sha256Hex` keep their signatures.
 *
 * `createRequire` rather than `await import()`: several callers are
 * synchronous. A builtin's `require` is the same module object `import`
 * returns. A default import, not `{ createRequire }`: a bundle banner that
 * declares its own `createRequire` (as esbuild banners commonly do) would
 * collide with a top-level binding of that name.
 */
import nodeModule from 'node:module';

type Crypto = typeof import('node:crypto');
type ChildProcess = typeof import('node:child_process');
type Readline = typeof import('node:readline');

const load = nodeModule.createRequire(import.meta.url);

let cryptoModule: Crypto | undefined;
let childProcessModule: ChildProcess | undefined;
let readlineModule: Readline | undefined;

/** `node:crypto`, loaded on the first call. */
export function nodeCrypto(): Crypto {
  return (cryptoModule ??= load('node:crypto') as Crypto);
}

/** `node:child_process`, loaded on the first call. */
export function nodeChildProcess(): ChildProcess {
  return (childProcessModule ??= load('node:child_process') as ChildProcess);
}

/** `node:readline`, loaded on the first call (only interactive prompts need it). */
export function nodeReadline(): Readline {
  return (readlineModule ??= load('node:readline') as Readline);
}
