/**
 * The parse-error -> `lexicon edit` hint (src/cli/lexicon-edit-hint.ts): the
 * store throws `Failed to parse lexicon YAML at <path>: ...` or
 * `Invalid lexicon at <path>: ...`, and four surfaces (the prompt hook, the
 * MCP server, `lexicon serve`, and the CLI's io.ts) read the same grammar to
 * name the command that opens the broken file. `.lexicon.yaml` gets
 * `lexicon edit --project`; anything else gets plain `lexicon edit`.
 */
import { describe, expect, it } from 'vitest';
import {
  LEXICON_PARSE_ERROR_RE,
  LEXICON_READ_ERROR_RE,
  lexiconParseErrorFile,
  unreadableLexiconEdit,
} from '../src/cli/lexicon-edit-hint.js';

describe('the store error grammars', () => {
  it('recognizes both parse prefixes and the read prefix, each exactly', () => {
    expect(LEXICON_PARSE_ERROR_RE.test('Failed to parse lexicon YAML at /x/lexicon.yaml: bad indent')).toBe(true);
    expect(LEXICON_PARSE_ERROR_RE.test('Invalid lexicon at /x/lexicon.yaml: terms[0]: bad')).toBe(true);
    expect(LEXICON_PARSE_ERROR_RE.test('Cannot read lexicon at /x: EACCES')).toBe(false);
    expect(LEXICON_PARSE_ERROR_RE.test('some other failure at /x: y')).toBe(false);
    expect(LEXICON_READ_ERROR_RE.test('Cannot read lexicon at /x: EACCES')).toBe(true);
    expect(LEXICON_READ_ERROR_RE.test('Failed to parse lexicon YAML at /x: y')).toBe(false);
  });
});

describe('lexiconParseErrorFile', () => {
  it('extracts the path a parse or validation error names', () => {
    expect(lexiconParseErrorFile('Failed to parse lexicon YAML at /home/u/.config/lexicon/lexicon.yaml: map keys must be unique')).toBe(
      '/home/u/.config/lexicon/lexicon.yaml',
    );
    expect(lexiconParseErrorFile('Invalid lexicon at /repo/.lexicon.yaml: terms[2].canonical: required')).toBe('/repo/.lexicon.yaml');
  });

  it('stops the path at the first ": " separator, so the detail text is not absorbed', () => {
    expect(lexiconParseErrorFile('Invalid lexicon at /x/lexicon.yaml: terms[0]: bad')).toBe('/x/lexicon.yaml');
  });

  it('returns undefined for read errors and unrelated messages', () => {
    expect(lexiconParseErrorFile('Cannot read lexicon at /x: EACCES')).toBeUndefined();
    expect(lexiconParseErrorFile('lexicon is not installed')).toBeUndefined();
    expect(lexiconParseErrorFile('')).toBeUndefined();
  });
});

describe('unreadableLexiconEdit', () => {
  it('names `lexicon edit --project` for a project file, `lexicon edit` otherwise', () => {
    expect(unreadableLexiconEdit('Invalid lexicon at /repo/.lexicon.yaml: bad')).toBe('lexicon edit --project');
    expect(unreadableLexiconEdit('Failed to parse lexicon YAML at /repo/sub/.lexicon.yaml: bad')).toBe('lexicon edit --project');
    expect(unreadableLexiconEdit('Failed to parse lexicon YAML at /home/u/.config/lexicon/lexicon.yaml: bad')).toBe('lexicon edit');
    // The basename decides: a file merely named like the project file in a
    // backup still counts, but lexicon.yaml.bak does not.
    expect(unreadableLexiconEdit('Invalid lexicon at /repo/.lexicon.yaml.bak: bad')).toBe('lexicon edit');
  });

  it('splits the basename on backslashes too: a Windows-style path reads as a project file', () => {
    // The error may carry a Windows path whatever platform prints the hint.
    expect(unreadableLexiconEdit('Invalid lexicon at C:\\repo\\.lexicon.yaml: bad')).toBe('lexicon edit --project');
    expect(unreadableLexiconEdit('Invalid lexicon at C:\\Users\\u\\lexicon.yaml: bad')).toBe('lexicon edit');
  });

  it('returns undefined when the message names no parseable file', () => {
    expect(unreadableLexiconEdit('Cannot read lexicon at /x: EACCES')).toBeUndefined();
    expect(unreadableLexiconEdit('some other failure')).toBeUndefined();
  });
});
