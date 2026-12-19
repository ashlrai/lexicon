#!/usr/bin/env node
import { createRequire as __lexiconCreateRequire } from "node:module";
const require = __lexiconCreateRequire(import.meta.url);
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __require = /* @__PURE__ */ ((x) => typeof require !== "undefined" ? require : typeof Proxy !== "undefined" ? new Proxy(x, {
  get: (a, b) => (typeof require !== "undefined" ? require : a)[b]
}) : x)(function(x) {
  if (typeof require !== "undefined") return require.apply(this, arguments);
  throw Error('Dynamic require of "' + x + '" is not supported');
});
var __commonJS = (cb, mod) => function __require2() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target2) => (target2 = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target2, "default", { value: mod, enumerable: true }) : target2,
  mod
));

// builtin-cjs:node:fs
var require_node_fs = __commonJS({
  "builtin-cjs:node:fs"(exports, module) {
    module.exports = __require("node:fs");
  }
});

// builtin-cjs:node:module
var require_node_module = __commonJS({
  "builtin-cjs:node:module"(exports, module) {
    module.exports = __require("node:module");
  }
});

// builtin-cjs:node:path
var require_node_path = __commonJS({
  "builtin-cjs:node:path"(exports, module) {
    module.exports = __require("node:path");
  }
});

// builtin-cjs:node:os
var require_node_os = __commonJS({
  "builtin-cjs:node:os"(exports, module) {
    module.exports = __require("node:os");
  }
});

// builtin-cjs:node:url
var require_node_url = __commonJS({
  "builtin-cjs:node:url"(exports, module) {
    module.exports = __require("node:url");
  }
});

// src/util/compile-cache.ts
var import_node_fs = __toESM(require_node_fs());
var import_node_module = __toESM(require_node_module());
var import_node_path2 = __toESM(require_node_path());

// src/util/xdg.ts
var import_node_path = __toESM(require_node_path());
var import_node_os = __toESM(require_node_os());

// src/util/errors.ts
function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}
function actionableError(message, nextStep) {
  return Object.assign(new Error(message), { nextStep });
}

// src/util/xdg.ts
function absoluteOr(value, fallback) {
  const trimmed = value?.trim();
  if (!trimmed) return fallback();
  return import_node_path.default.isAbsolute(trimmed) ? trimmed : fallback();
}
function usableHome(home) {
  const trimmed = home.trim();
  if (trimmed && import_node_path.default.isAbsolute(trimmed)) return home;
  let fromUserDb;
  try {
    fromUserDb = import_node_os.default.userInfo().homedir;
  } catch {
  }
  if (fromUserDb && import_node_path.default.isAbsolute(fromUserDb)) return fromUserDb;
  const what = trimmed ? `the relative path ${JSON.stringify(trimmed)}` : "empty";
  throw actionableError(
    `no usable home directory: HOME is ${what} and the user database has none; set HOME to an absolute path, or LEXICON_PATH to the lexicon file`,
    "export HOME=<absolute path> (or LEXICON_PATH=<lexicon file>), then run the command again"
  );
}
function xdgConfigHome(env = process.env, home = import_node_os.default.homedir()) {
  return absoluteOr(env.XDG_CONFIG_HOME, () => import_node_path.default.join(usableHome(home), ".config"));
}
function globalLexiconPath(env = process.env, home = import_node_os.default.homedir()) {
  return env.LEXICON_PATH || import_node_path.default.join(xdgConfigHome(env, home), "lexicon", "lexicon.yaml");
}

// src/util/compile-cache.ts
var COMPILE_CACHE_DIR_NAME = "node-compile-cache";
function enableCompileCache(opts = {}) {
  try {
    const enable = import_node_module.default.enableCompileCache;
    if (typeof enable !== "function") return;
    const lexiconDir = import_node_path2.default.dirname(import_node_path2.default.resolve(globalLexiconPath()));
    if (opts.onlyBesideExistingLexiconDir && !(0, import_node_fs.existsSync)(lexiconDir)) return;
    enable(import_node_path2.default.join(lexiconDir, COMPILE_CACHE_DIR_NAME));
  } catch {
  }
}

// src/util/package.ts
var import_node_fs2 = __toESM(require_node_fs());
var import_node_path3 = __toESM(require_node_path());
var import_node_url = __toESM(require_node_url());

// src/util/record.ts
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// src/util/package.ts
var PACKAGE_NAME = "@ashlr/lexicon";
var UNKNOWN_VERSION = "0.0.0";
function packageVersion(moduleUrl) {
  return locatePackage(moduleUrl)?.version ?? UNKNOWN_VERSION;
}
var located = /* @__PURE__ */ new Map();
function locatePackage(from) {
  if (!located.has(from)) located.set(from, locatePackageUncached(from));
  return located.get(from);
}
function locatePackageUncached(from) {
  let dir = from.startsWith("file:") ? import_node_path3.default.dirname((0, import_node_url.fileURLToPath)(from)) : import_node_path3.default.resolve(from);
  for (; ; ) {
    try {
      const pkg = JSON.parse((0, import_node_fs2.readFileSync)(import_node_path3.default.join(dir, "package.json"), "utf8"));
      if (isRecord(pkg) && pkg.name === PACKAGE_NAME) {
        return { root: dir, version: typeof pkg.version === "string" ? pkg.version : UNKNOWN_VERSION };
      }
    } catch {
    }
    const parent = import_node_path3.default.dirname(dir);
    if (parent === dir) return void 0;
    dir = parent;
  }
}

// src/util/flag-output.ts
var HOOK_USAGE = "Usage: hook.mjs [--version] [--help]  (Claude Code UserPromptSubmit and SessionStart hook for the personal lexicon; reads the hook JSON on stdin)";
function entryFlagOutput(argv, moduleUrl, usage) {
  if (argv.includes("--version") || argv.includes("-v")) return packageVersion(moduleUrl);
  if (argv.includes("--help") || argv.includes("-h")) return usage;
  return void 0;
}

// src/hooks/plugin-entry.ts
var flagOutput = entryFlagOutput(process.argv.slice(2), import.meta.url, HOOK_USAGE);
if (flagOutput !== void 0) {
  process.stdout.write(`${flagOutput}
`);
  process.exit(0);
}
enableCompileCache();
var target = new URL("./hook-main.mjs", import.meta.url).href;
var BUNDLE_NEXT_STEP = "update the plugin with `claude plugin update lexicon@ashlrai` (restart Claude Code after), or for an npm install run `npm install -g @ashlr/lexicon` then `lexicon install claude --apply`";
var hook;
try {
  const loaded = await import(target);
  if (typeof loaded.main !== "function") throw new Error(`${target} has no main export`);
  hook = loaded;
} catch (err) {
  process.stderr.write(`lexicon hook: ${errorMessage(err)}
  ${BUNDLE_NEXT_STEP}
`);
  process.exitCode = 0;
}
if (hook) {
  try {
    await hook.main();
  } catch (err) {
    process.stderr.write(`lexicon hook: ${errorMessage(err)}
`);
    process.exitCode = 0;
  }
}
