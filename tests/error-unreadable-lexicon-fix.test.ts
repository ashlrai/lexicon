import { describe, expect, it } from 'vitest';
import { unreadableLexiconHint } from '../src/cli/io.js';

// Catches: a lexicon file the user could not read ("permission denied") was told
// "make that path readable" with no command; the exact chmod is now named.
describe('unreadableLexiconHint for a permission error', () => {
  it('names the exact chmod for the file', () => {
    const hint = unreadableLexiconHint('Cannot read lexicon at /home/me/.config/lexicon/lexicon.yaml: permission denied (EACCES)');
    expect(hint).toBe(
      'the command stopped and nothing was changed; make that file readable and writable by you (run: chmod u+rw /home/me/.config/lexicon/lexicon.yaml), or point LEXICON_PATH at a file you own, then check it with: lexicon doctor',
    );
  });

  it('quotes a path with spaces so the command can be pasted', () => {
    const hint = unreadableLexiconHint('Cannot read lexicon at /Users/me/My Files/lex.yaml: permission denied (EACCES)');
    expect(hint).toContain("chmod u+rw '/Users/me/My Files/lex.yaml'");
  });

  it('keeps the general advice for other read failures', () => {
    const hint = unreadableLexiconHint('Cannot read lexicon at /x/notes.txt/lexicon.yaml: /x/notes.txt is not a directory, so no lexicon file can be there');
    expect(hint).toContain('make that path readable or point LEXICON_PATH at a file in an existing directory');
    expect(hint).not.toContain('chmod');
  });
});
