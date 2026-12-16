/**
 * Plain string helpers. Dependency-free on purpose: `src/util/` is the bottom
 * of the import graph, so anything may import from it and nothing here may
 * import back. Browser-safe (the extension bundles the importers).
 */

/**
 * `text` without a leading byte order mark. Notepad, PowerShell's
 * Set-Content and some dictionary exports write one, and it is not part of
 * the JSON, YAML, CSV or plain text that follows.
 */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * How this tool formats every JSON document it writes, to a file or to
 * stdout: 2-space indent and one trailing newline, so a config this tool
 * touched stays diffable against one a human edited.
 */
export function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * `s` without ANSI SGR (color and style) sequences, the only escapes the CLI
 * styler emits. Used where a command's styled human output is captured into
 * a `--json` document.
 */
export function stripSgr(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}
