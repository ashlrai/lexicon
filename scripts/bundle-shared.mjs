/**
 * esbuild settings shared by the plugin bundles (scripts/build-bundle.mjs) and
 * the CLI bundle (scripts/build-cli-bundle.mjs).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// esbuild's ESM output has no `require`, but bundled CommonJS packages (yaml
// does `require('process')` at module scope) still call it; give them Node's.
export const banner = [
  'import { createRequire as __lexiconCreateRequire } from "node:module";',
  'const require = __lexiconCreateRequire(import.meta.url);',
].join('\n');

/**
 * Every module under src/ is free of import-time side effects (no module is
 * imported for its effects; entry points are never imported by another
 * module), so tell esbuild it may drop any module whose exports go unused.
 * Without this it keeps whole modules for a top-level `new Set(...)` or a
 * regex, which pulled harvest, import-sources and their `node:child_process`
 * import into the prompt hook, where every millisecond of startup counts.
 * Scoped to our own files: dependencies keep their own package.json answer.
 */
const srcDir = resolve(root, 'src');
export const sideEffectFreeSrc = {
  name: 'side-effect-free-src',
  setup(b) {
    b.onResolve({ filter: /^\.\.?\// }, async (args) => {
      if (args.pluginData?.sideEffectFreeSrc || !args.importer.startsWith(srcDir)) return undefined;
      const resolved = await b.resolve(args.path, {
        kind: args.kind,
        importer: args.importer,
        resolveDir: args.resolveDir,
        pluginData: { sideEffectFreeSrc: true },
      });
      if (resolved.errors.length > 0 || !resolved.path.startsWith(srcDir)) return resolved;
      return { ...resolved, sideEffects: false };
    });
  },
};

/**
 * Load `node:` builtins with the banner's `require` instead of an ESM import.
 * An ESM import of a builtin builds a facade that reads every export once,
 * and for `node:fs` that read alone pulls in the whole streams stack (the
 * lazy `ReadStream` getter): about 10 ms of the prompt hook's startup, for
 * APIs it never touches. `require` hands back the same module object without
 * the facade. Dynamic imports stay lazy (esbuild keeps them behind a promise).
 */
export const builtinsViaRequire = {
  name: 'builtins-via-require',
  setup(b) {
    b.onResolve({ filter: /^node:/ }, (args) =>
      args.namespace === 'builtin-cjs' ? { path: args.path, external: true } : { path: args.path, namespace: 'builtin-cjs' },
    );
    b.onLoad({ filter: /.*/, namespace: 'builtin-cjs' }, (args) => ({
      contents: `module.exports = require(${JSON.stringify(args.path)});`,
      loader: 'js',
    }));
  },
};

/**
 * The MCP SDK's server constructor builds an Ajv instance (plus ajv-formats)
 * even though the server only needs it for elicitation and tool output
 * schemas, which Lexicon never uses. Evaluating and constructing Ajv was
 * about a fifth of the MCP server's startup CPU. Swap the SDK's provider for
 * one with the same shape that `require`s Ajv on the first `getValidator`
 * call; esbuild wraps that `require` in a lazy module initializer, so an
 * unused Ajv is never run.
 */
export const lazyAjvProvider = {
  name: 'lazy-ajv-provider',
  setup(b) {
    b.onResolve({ filter: /validation\/ajv-provider\.js$/ }, (args) =>
      args.importer.includes('@modelcontextprotocol') ? { path: 'ajv-provider', namespace: 'lazy-ajv' } : undefined,
    );
    b.onLoad({ filter: /.*/, namespace: 'lazy-ajv' }, () => ({
      resolveDir: root,
      loader: 'js',
      contents: `
export class AjvJsonSchemaValidator {
  constructor(ajv) { this._ajv = ajv; }
  _instance() {
    if (!this._ajv) {
      const A = require('ajv');
      const addFormats = require('ajv-formats');
      this._ajv = new (A.default ?? A)({ strict: false, validateFormats: true, validateSchema: false, allErrors: true });
      (addFormats.default ?? addFormats)(this._ajv);
    }
    return this._ajv;
  }
  getValidator(schema) {
    const ajv = this._instance();
    const check = '$id' in schema && typeof schema.$id === 'string' ? ajv.getSchema(schema.$id) ?? ajv.compile(schema) : ajv.compile(schema);
    return (input) => check(input)
      ? { valid: true, data: input, errorMessage: undefined }
      : { valid: false, data: undefined, errorMessage: ajv.errorsText(check.errors) };
  }
}
`,
    }));
  },
};

/**
 * commander requires `node:child_process` at the top of lib/command.js, but
 * only uses it to spawn git-style executable subcommands, which Lexicon never
 * declares. The require loads `child_process` plus `net`, `dgram` and the
 * stream stack on every CLI run. Defer it to the first spawn. The match is
 * exact and throws when it stops matching, so a commander upgrade that moves
 * the line fails the build instead of silently losing the saving.
 */
const COMMANDER_REQUIRE = "const childProcess = require('node:child_process');";
export const lazyCommanderChildProcess = {
  name: 'lazy-commander-child-process',
  setup(b) {
    b.onLoad({ filter: /[\\/]commander[\\/]lib[\\/]command\.js$/ }, (args) => {
      const code = readFileSync(args.path, 'utf8');
      if (!code.includes(COMMANDER_REQUIRE)) throw new Error('commander no longer requires node:child_process the expected way; update lazyCommanderChildProcess');
      return {
        contents: code.replace(COMMANDER_REQUIRE, "const childProcess = { spawn: (...a) => require('node:child_process').spawn(...a) };"),
        loader: 'js',
      };
    });
  },
};
