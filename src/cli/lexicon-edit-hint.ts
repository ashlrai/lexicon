/**
 * The `lexicon edit` command a parse error names, and the store.ts error
 * grammar four layers recognize (the hook, the MCP server, serve and doctor
 * each used to spell the same two prefixes). Kept out of io.ts so the MCP
 * server can report the same hint without loading the core.
 */

/**
 * The message store.ts throws for a lexicon file that does not parse or
 * validate: `Failed to parse lexicon YAML at <path>: ...` or
 * `Invalid lexicon at <path>: ...`.
 */
export const LEXICON_PARSE_ERROR_RE = /^(?:Failed to parse lexicon YAML|Invalid lexicon) at /;

/**
 * The message for a lexicon file that could not be read at all
 * (`Cannot read lexicon at <path>: ...`: a LEXICON_PATH under a file, a
 * permission error): no parse error for an editor to fix, the path itself is.
 */
export const LEXICON_READ_ERROR_RE = /^Cannot read lexicon at /;

const LEXICON_PARSE_ERROR_FILE_RE = /^(?:Failed to parse lexicon YAML|Invalid lexicon) at (.+?): /;

/** The file a store parse/validation error names, else undefined. */
export function lexiconParseErrorFile(message: string): string | undefined {
  return LEXICON_PARSE_ERROR_FILE_RE.exec(message)?.[1];
}

/**
 * The `lexicon edit` command that opens the file a store parse/validation
 * error names (`--project` for a `.lexicon.yaml`), or undefined when the
 * message is not one. The MCP server words its own next step around it.
 * The basename is split on `\` too: an error can carry a Windows-style path
 * whatever platform reads it.
 */
export function unreadableLexiconEdit(message: string): string | undefined {
  const file = lexiconParseErrorFile(message);
  if (file === undefined) return undefined;
  return file.split(/[/\\]/).pop() === '.lexicon.yaml' ? 'lexicon edit --project' : 'lexicon edit';
}
