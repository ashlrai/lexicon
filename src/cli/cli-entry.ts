/**
 * Where the built CLI (`dist/cli/index.js`) lives, for anything that writes a
 * path to it into a file that outlives the current process: the launchd plist
 * and systemd unit behind `lexicon serve --install`, and the client configs
 * behind `lexicon install`. Resolving relative to `import.meta.url` is wrong
 * inside the plugin bundle (`plugin/mcp-server.mjs` inlines this module, so
 * "next to me" is `plugin/index.js`, which does not exist); the lookup here
 * walks up to the `@ashlr/lexicon` package.json instead, which works from
 * src/, dist/ and plugin/ alike. No imports from the rest of the CLI, so the
 * doctor and the installers can share it without a cycle.
 */
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { actionableError } from '../util/errors.js';
import { findOnPathSync } from '../util/which.js';
import { findPackageRoot } from '../util/package.js';

/** Re-exported from util/package.ts, which does the package.json walk. */
export { PACKAGE_NAME, findPackageRoot } from '../util/package.js';

/** Environment variable that overrides every other CLI location. */
export const CLI_ENV_VAR = 'LEXICON_CLI';

interface CliEntryOptions {
  /** An explicit path wins over everything else (a caller that already knows). */
  cliPath?: string;
  /** Environment to read `LEXICON_CLI` and `PATH` from. Default process.env. */
  env?: NodeJS.ProcessEnv;
  /** Module to start the package.json walk from. Default: this module. */
  moduleUrl?: string;
}

/**
 * The absolute path of the CLI entry point, in order of preference:
 *
 *   1. `opts.cliPath`;
 *   2. `$LEXICON_CLI`;
 *   3. `<package root>/dist/cli/index.js` when that file exists, the root
 *      being found by walking up from `moduleUrl` (works from dist/ and from
 *      the plugin/ bundles);
 *   4. a `lexicon` binary on PATH, resolved through its symlinks (an npm
 *      global install links `bin/lexicon` to `dist/cli/index.js`), accepted
 *      only when it is a Node script;
 *
 * else a readable Error. Existence is checked only for 3 and 4: an explicit
 * path is returned as given so the caller can report it precisely.
 */
export function resolveCliEntry(opts: CliEntryOptions = {}): string {
  if (opts.cliPath !== undefined && opts.cliPath !== '') return path.resolve(opts.cliPath);
  const env = opts.env ?? process.env;
  const override = env[CLI_ENV_VAR];
  if (override !== undefined && override.trim() !== '') return path.resolve(override.trim());

  const root = findPackageRoot(opts.moduleUrl ?? import.meta.url);
  const built = root ? path.join(root, 'dist', 'cli', 'index.js') : undefined;
  if (built && existsSync(built)) return built;

  const onPath = findOnPathSync('lexicon', { env });
  if (onPath) {
    let real = onPath;
    try {
      real = realpathSync(onPath);
    } catch {
      // keep the PATH entry
    }
    if (/\.(?:[cm]?js)$/i.test(real)) return real;
    throw actionableError(
      `found lexicon on PATH at ${onPath} but it is not a Node script (${real}); ` +
        `set ${CLI_ENV_VAR} to the built CLI (dist/cli/index.js)`,
      `point ${CLI_ENV_VAR} at the built CLI (export ${CLI_ENV_VAR}=/path/to/dist/cli/index.js), or install the npm package (npm i -g @ashlr/lexicon)`,
    );
  }

  throw actionableError(
    `could not locate the lexicon CLI: ${built ?? 'no @ashlr/lexicon package.json above ' + (opts.moduleUrl ?? import.meta.url)}` +
      `${built ? ' does not exist' : ''} and no lexicon binary is on PATH; run npm run build, or set ${CLI_ENV_VAR}=/path/to/dist/cli/index.js`,
    `run npm run build from the repo, install globally (npm i -g @ashlr/lexicon), or set ${CLI_ENV_VAR}=/path/to/dist/cli/index.js`,
  );
}
