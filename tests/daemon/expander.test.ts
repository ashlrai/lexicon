import { describe, expect, it } from 'vitest';
import type { Lexicon } from '../../src/core/types.js';
import { Expander, graphemeCount, isExpanderNamedKey } from '../../src/daemon/expander.js';
import type { ExpansionAction } from '../../src/daemon/expander.js';

const lexicon: Lexicon = {
  version: 1,
  terms: [
    { canonical: 'Ashlr.AI', aliases: ['Ashler', 'ash ler'] },
    { canonical: 'Supabase', aliases: ['soup a base'] },
    { canonical: 'Zoë', aliases: ['zoey'] },
  ],
};

/** A text field driven by the expander's actions, as a key source would. */
class Field {
  value = '';
  readonly actions: ExpansionAction[] = [];
  constructor(readonly expander: Expander = new Expander(lexicon)) {}

  type(s: string, perKey = true): this {
    for (const chunk of perKey ? [...s] : [s]) {
      this.value += chunk;
      this.apply(this.expander.type(chunk));
    }
    return this;
  }

  backspace(): this {
    const graphemes = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(this.value)];
    this.value = graphemes.slice(0, -1).map((g) => g.segment).join('');
    this.apply(this.expander.key('Backspace'));
    return this;
  }

  private apply(action: ExpansionAction | undefined): void {
    if (!action) return;
    this.actions.push(action);
    const graphemes = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(this.value)];
    expect(action.backspaces).toBeLessThanOrEqual(graphemes.length);
    this.value = graphemes.slice(0, graphemes.length - action.backspaces).map((g) => g.segment).join('') + action.insert;
  }
}

describe('Expander', () => {
  it('expands an alias when the space after it is typed', () => {
    const f = new Field().type('I work at Ashler');
    expect(f.actions).toHaveLength(0);
    f.type(' ');
    expect(f.value).toBe('I work at Ashlr.AI ');
    expect(f.actions[0]).toMatchObject({ kind: 'expand', backspaces: 7, insert: 'Ashlr.AI ' });
    expect(f.actions[0]!.replacements).toEqual([{ original: 'Ashler', replacement: 'Ashlr.AI', canonical: 'Ashlr.AI' }]);
    expect(f.expander.buffer).toBe(f.value);
  });

  it('keeps trailing punctuation and corrects when the following space arrives', () => {
    const f = new Field().type('at Ashler.');
    expect(f.actions).toHaveLength(0);
    f.type(' Next');
    expect(f.value).toBe('at Ashlr.AI. Next');
  });

  it('never fires inside a URL, an email or a domain as it is typed', () => {
    expect(new Field().type('mail foo@ashler.io and see https://ashler.com/x ').value).toBe('mail foo@ashler.io and see https://ashler.com/x ');
  });

  it('expands a multi-word alias whose first word was already settled', () => {
    const f = new Field().type('built on soup a base today');
    expect(f.value).toBe('built on Supabase today');
    expect(f.actions).toHaveLength(1);
    expect(new Field().type('ash ler ').value).toBe('Ashlr.AI ');
  });

  it('corrects a whole injected chunk in one action', () => {
    const f = new Field().type('Ashler and soup a base ', false);
    expect(f.value).toBe('Ashlr.AI and Supabase ');
    expect(f.actions).toHaveLength(1);
    expect(f.actions[0]!.backspaces).toBe('Ashler and soup a base '.length);
  });

  it('does not touch an unfinished word or a chunk with no whitespace', () => {
    expect(new Field().type('Ashler').actions).toHaveLength(0);
    expect(new Field().type('Ashler', false).actions).toHaveLength(0);
  });

  it('leaves non-alias words alone: no phonetic or fuzzy guessing by default', () => {
    expect(new Field().type('Ashlerr Ashlir ').value).toBe('Ashlerr Ashlir ');
  });

  it('undoes on Backspace right after an expansion and never re-expands that word', () => {
    const f = new Field().type('at Ashler ');
    expect(f.value).toBe('at Ashlr.AI ');
    f.backspace();
    expect(f.value).toBe('at Ashler');
    expect(f.actions[1]).toMatchObject({ kind: 'undo', insert: 'Ashler' });
    f.type(' is fine ');
    expect(f.value).toBe('at Ashler is fine ');
    // A later occurrence still expands.
    f.type('Ashler ');
    expect(f.value).toBe('at Ashler is fine Ashlr.AI ');
  });

  it('a Backspace after typing more is an ordinary edit, not an undo', () => {
    const f = new Field().type('Ashler x');
    expect(f.value).toBe('Ashlr.AI x');
    f.backspace();
    expect(f.value).toBe('Ashlr.AI ');
    expect(f.actions).toHaveLength(1);
    expect(f.expander.buffer).toBe('Ashlr.AI ');
  });

  it('re-checks a word the user backspaced into and retyped', () => {
    const f = new Field().type('Ashlex');
    f.backspace().backspace();
    f.type('er ');
    expect(f.value).toBe('Ashlr.AI ');
  });

  it('never matches starting inside its own output', () => {
    const f = new Field().type('Ashler ler ');
    expect(f.value).toBe('Ashlr.AI ler ');
  });

  it.each(['Enter', 'Tab', 'Escape', 'Left', 'Home', 'reset'] as const)('%s forgets the buffer, so nothing earlier is rewritten', (k) => {
    const f = new Field().type('soup a');
    f.expander.key(k);
    expect(f.expander.buffer).toBe('');
    f.value = '';
    f.type(' base ');
    expect(f.value).toBe(' base ');
  });

  it('counts Backspaces in graphemes', () => {
    expect(graphemeCount('Zoë 👍🏽 ')).toBe(6);
    const f = new Field().type('hi 👍🏽 zoey ', false);
    expect(f.value).toBe('hi 👍🏽 Zoë ');
    expect(f.actions[0]!.backspaces).toBe(5);
  });

  it('keeps a bounded buffer cut at whitespace, and still expands after it', () => {
    const e = new Expander(lexicon, { maxBuffer: 40 });
    const f = new Field(e).type('word '.repeat(30));
    expect(e.buffer.length).toBeLessThanOrEqual(40);
    expect(e.buffer.startsWith('word ')).toBe(true);
    f.type('Ashler ');
    expect(f.value.endsWith('word Ashlr.AI ')).toBe(true);
  });

  it('uses a new lexicon from the next word, keeping the buffer', () => {
    const e = new Expander({ version: 1, terms: [] });
    const f = new Field(e).type('Ashler ');
    expect(f.value).toBe('Ashler ');
    e.setIndex(lexicon);
    expect(e.buffer).toBe('Ashler ');
    f.type('and Ashler ');
    expect(f.value).toBe('Ashler and Ashlr.AI ');
  });

  it('can opt into the fuzzier tiers', () => {
    const e = new Expander(lexicon, { normalize: { phonetic: true, fuzzy: true } });
    expect(new Field(e).type('Ashlerr ').value).toBe('Ashlr.AI ');
  });

  it('recognises the named keys', () => {
    expect(isExpanderNamedKey('Backspace')).toBe(true);
    expect(isExpanderNamedKey('a')).toBe(false);
  });

  describe('context-gated expansion', () => {
    const ecosystemLexicon: Lexicon = {
      version: 1,
      terms: [
        { canonical: 'Ashlr.AI', aliases: ['Ashler'] },
        { canonical: 'Phantom', aliases: ['fantom'] },
        { canonical: 'Locus', aliases: ['Lucas'], context: ['phantom', 'ashlr', 'com.apple.Terminal'] },
        { canonical: 'Weyv', aliases: ['wave'], context: ['ashlr', 'phantom', 'locus', 'com.example'] },
      ],
    };

    it('leaves context-gated terms alone without matching buffer or caller context', () => {
      const f = new Field(new Expander(ecosystemLexicon, { context: { bundleId: 'com.apple.MobileSMS' } }));
      f.type('ask Lucas to wave ');
      expect(f.value).toBe('ask Lucas to wave ');
      expect(f.actions).toHaveLength(0);
    });

    it('expands context-gated terms from bundleId and preserves context across Enter', () => {
      const e = new Expander(ecosystemLexicon, { context: { bundleId: 'com.apple.Terminal' } });
      const f = new Field(e).type('check Lucas ');
      expect(f.value).toBe('check Locus ');
      expect(f.actions[0]).toMatchObject({ kind: 'expand', backspaces: 6, insert: 'Locus ' });
      // Enter forgets the buffer, not the focused app's bundleId.
      e.key('Enter');
      f.value = '';
      f.type('ping Lucas ');
      expect(f.value).toBe('ping Locus ');
      // Switching to another app stops the gated expansion.
      e.setContext({ bundleId: 'com.apple.MobileSMS' });
      f.type('and Lucas ');
      expect(f.value).toBe('ping Locus and Lucas ');
    });

    it('expands from recentText even after the rolling buffer trims past maxBuffer', () => {
      const e = new Expander(ecosystemLexicon, { maxBuffer: 32, context: { recentText: 'Working on Phantom' } });
      const f = new Field(e).type('word '.repeat(20));
      expect(e.buffer.length).toBeLessThanOrEqual(32);
      f.type('check Lucas and wave ');
      expect(f.value.endsWith('check Locus and Weyv ')).toBe(true);
    });

    it('does not join tokens across recentText and bundleId boundaries', () => {
      const e = new Expander(ecosystemLexicon, { context: { recentText: 'com', bundleId: 'example' } });
      const f = new Field(e).type('wave ');
      expect(f.value).toBe('wave ');
      expect(f.actions).toHaveLength(0);
    });

    it('supports Backspace undo after a context-gated expansion without re-expanding', () => {
      const e = new Expander(ecosystemLexicon, { context: { bundleId: 'com.apple.Terminal' } });
      const f = new Field(e).type('Lucas ');
      expect(f.value).toBe('Locus ');
      f.backspace();
      expect(f.value).toBe('Lucas');
      expect(f.actions[1]).toMatchObject({ kind: 'undo', insert: 'Lucas' });
      f.type(' is a colleague ');
      expect(f.value).toBe('Lucas is a colleague ');
    });

    it('returns a defensive copy of context and clears initial normalize.context via setContext(undefined)', () => {
      const e = new Expander(ecosystemLexicon, { normalize: { context: { recentText: 'Phantom', bundleId: '' } } });
      expect(e.context).toEqual({ recentText: 'Phantom' });
      const snapshot = e.context!;
      snapshot.recentText = 'mutated';
      expect(e.context).toEqual({ recentText: 'Phantom' });
      e.setContext(undefined);
      expect(e.context).toBeUndefined();
      expect(new Field(e).type('Lucas ').value).toBe('Lucas ');
    });
  });
});
