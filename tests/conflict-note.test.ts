/**
 * The sentences a learn/add answer uses to report a conflict or a no-op
 * (src/core/conflict-note.ts). Agents and the extension read these, so the
 * contract is what they name: the spelling, the term, the file, and a command
 * (or tool call) that runs as printed.
 */
import { describe, expect, it } from 'vitest';
import {
  conflictNote,
  conflictRemoveCommand,
  conflictRemoveTermCommand,
  learnUnchangedNote,
  reversedCorrectionNote,
  unchangedTermNote,
} from '../src/core/conflict-note.js';
import type { LearnConflict } from '../src/core/conflict-note.js';

const alias: LearnConflict = { canonical: 'Ashlr.AI', scope: 'global', as: 'alias', spelling: 'Ashlr' };
const own: LearnConflict = { canonical: 'Ashlr', scope: 'project', as: 'canonical', spelling: 'Ashlr' };

describe('remove commands', () => {
  it('limit the removal to the file that holds the term', () => {
    expect(conflictRemoveCommand(alias, undefined, 'linux')).toBe('lexicon remove Ashlr.AI --alias Ashlr --global');
    expect(conflictRemoveTermCommand(own, 'linux')).toBe('lexicon remove Ashlr --project');
  });

  it('quote a spelling so the shell does not expand it', () => {
    const c: LearnConflict = { ...alias, spelling: '$HOME Co' };
    expect(conflictRemoveCommand(c, undefined, 'linux')).toBe("lexicon remove Ashlr.AI --alias '$HOME Co' --global");
    expect(conflictRemoveCommand(c, undefined, 'win32')).toBe("lexicon remove Ashlr.AI --alias '$HOME Co' --global");
  });

  it('apply the display function to both names but not the flags', () => {
    expect(conflictRemoveCommand(alias, (s) => s.toUpperCase(), 'linux')).toBe('lexicon remove ASHLR.AI --alias ASHLR --global');
  });
});

describe('conflictNote', () => {
  it('is empty with no conflicts', () => {
    expect(conflictNote([])).toBe('');
  });

  it('tells a CLI reader to run the remove command, for an alias and for a whole term', () => {
    expect(conflictNote([alias], 'cli', 'linux')).toBe(
      '"Ashlr" is also an alias of "Ashlr.AI" (global), so it may still be corrected to that; ' +
        'if the user agrees, drop it with: lexicon remove Ashlr.AI --alias Ashlr --global',
    );
    expect(conflictNote([own], 'cli', 'linux')).toBe(
      '"Ashlr" is its own term (project), so it may still be kept as written; ' +
        'if the user never means it as its own term, drop it with: lexicon remove Ashlr --project',
    );
  });

  it('tells an MCP reader to call remove_term, never to run a shell command', () => {
    const note = conflictNote([alias, own], 'mcp');
    expect(note).toContain('call remove_term with canonical "Ashlr.AI", alias "Ashlr", scope "global".');
    expect(note).toContain('call remove_term with canonical "Ashlr", scope "project".');
    expect(note).not.toContain('lexicon remove');
  });

  it('joins several conflicts into one note, in order', () => {
    const note = conflictNote([alias, own], 'cli', 'linux');
    expect(note.indexOf('alias of')).toBeLessThan(note.indexOf('its own term'));
  });

  it('JSON-quotes spellings so a quote in one cannot break out of the sentence', () => {
    const note = conflictNote([{ ...alias, spelling: 'a "b" c' }], 'mcp');
    expect(note).toContain('"a \\"b\\" c" is also an alias');
  });
});

describe('unchangedTermNote', () => {
  it('says nothing was added and names the term', () => {
    expect(unchangedTermNote('Ashlr.AI')).toBe('Nothing was added: "Ashlr.AI" already has every alias and field given.');
  });
});

describe('learnUnchangedNote', () => {
  it('says an existing alias was already one', () => {
    expect(learnUnchangedNote('ashler', 'Ashlr.AI')).toBe('Nothing was added: "ashler" was already an alias of "Ashlr.AI".');
  });

  it('says a canonical heard in another case is already corrected', () => {
    expect(learnUnchangedNote('ashlr.ai', 'Ashlr.AI')).toBe(
      'Nothing was added: "Ashlr.AI" is already the canonical spelling; "ashlr.ai" is corrected to it.',
    );
  });

  it('reads the correction as the trimmed, whitespace-collapsed text and compares ignoring case and composition', () => {
    expect(learnUnchangedNote('  ash   ler ', 'Ashlr')).toBe('Nothing was added: "ash ler" was already an alias of "Ashlr".');
    // "e" + combining acute vs the precomposed character.
    expect(learnUnchangedNote('CAFÉ', 'café')).toContain('already the canonical spelling');
  });

  it('flags a reversed correction instead of claiming it is in place', () => {
    const note = learnUnchangedNote('Ashlr.AI', 'Ashlr.AI', { meant: 'Ashlr', platform: 'linux' });
    expect(note).toContain('"Ashlr" is an alias of "Ashlr.AI", so it is already corrected to "Ashlr.AI"');
    expect(note).toContain('the other way round from this correction ("Ashlr.AI" to "Ashlr")');
    expect(note).not.toContain('is already the canonical spelling');
  });

  it('is not reversed when the meant spelling is the canonical itself', () => {
    expect(learnUnchangedNote('ashlr.ai', 'Ashlr.AI', { meant: 'ASHLR.AI' })).toContain('is already the canonical spelling');
  });
});

describe('reversedCorrectionNote', () => {
  it('names lexicon edit for a global term, and --project for a project term', () => {
    expect(reversedCorrectionNote('Ashlr.AI', 'Ashlr', 'Ashlr.AI', 'global', 'cli', 'linux')).toContain('run lexicon edit and rename the term "Ashlr.AI" to "Ashlr"');
    expect(reversedCorrectionNote('Ashlr.AI', 'Ashlr', 'Ashlr.AI', 'project', 'cli', 'linux')).toContain('run lexicon edit --project and rename');
  });

  it('names the remove_term then add_term calls for MCP, scoped to the file', () => {
    const note = reversedCorrectionNote('Ashlr.AI', 'Ashlr', 'Ashlr.AI', 'project', 'mcp');
    expect(note).toContain('call remove_term with canonical "Ashlr.AI", scope "project"');
    expect(note).toContain('add_term with canonical "Ashlr", scope "project"');
    expect(note).not.toContain('lexicon edit');
  });
});
