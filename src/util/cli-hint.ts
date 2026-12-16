/**
 * A `lexicon` CLI command as an agent should name it to the user. A user who
 * installed only the Claude Code plugin has no `lexicon` on PATH, so the same
 * command through npx follows it.
 */
export function cliCommand(args: string): string {
  return `\`lexicon ${args}\` (or \`npx @ashlr/lexicon ${args}\`)`;
}

const UNREADABLE_LEXICON_RE = /^(?:Failed to parse lexicon YAML|Invalid lexicon) at (.+?): /;

/**
 * The `lexicon edit` command that opens the file a store parse/validation
 * error names (`--project` for a `.lexicon.yaml`), or undefined when the
 * message is not one. Shared by the CLI, MCP server and Claude Code hook.
 */
export function unreadableLexiconEdit(message: string): string | undefined {
  const m = UNREADABLE_LEXICON_RE.exec(message);
  if (!m) return undefined;
  return /(?:^|[\\/])\.lexicon\.yaml$/.test(m[1] ?? '') ? 'lexicon edit --project' : 'lexicon edit';
}
