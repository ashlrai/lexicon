import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_CORRECTION_LENGTH } from '../src/core/caps.js';
import { PENDING_FILE_NAME, alreadyKnown, pendingId, pendingPathFor, queueRefusal } from '../src/core/pending.js';
import type { Lexicon } from '../src/core/types.js';

const lexicon = { version: 1, terms: [{ canonical: 'Ashlr.AI', aliases: ['Ashler', 'Ashlar'] }] } as unknown as Lexicon;

describe('which corrections may be queued for review', () => {
  it('accepts an ordinary correction', () => {
    expect(queueRefusal('Ashler', 'Ashlr.AI')).toBeUndefined();
  });

  it('refuses a blank side, however much whitespace it holds', () => {
    expect(queueRefusal('', 'Ashlr.AI')).toBe('empty');
    expect(queueRefusal('Ashler', ' \t\n ')).toBe('empty');
  });

  it('refuses a side past the length cap, but not one exactly at it', () => {
    expect(queueRefusal('x'.repeat(MAX_CORRECTION_LENGTH), 'y')).toBeUndefined();
    expect(queueRefusal('x'.repeat(MAX_CORRECTION_LENGTH + 1), 'y')).toBe('too-long');
    expect(queueRefusal('y', 'x'.repeat(MAX_CORRECTION_LENGTH + 1))).toBe('too-long');
  });

  it('measures the length after whitespace is collapsed', () => {
    expect(queueRefusal(`a${' '.repeat(200)}b`, 'c')).toBeUndefined();
  });

  it('refuses a correction that changes nothing, but a case change is a correction', () => {
    expect(queueRefusal('Ashlr.AI', ' Ashlr.AI ')).toBe('same');
    expect(queueRefusal('ashlr.ai', 'Ashlr.AI')).toBeUndefined();
  });
});

describe('pendingId', () => {
  it('is stable, 8 hex characters, and ignores case and spacing so a repeat counts as the same entry', () => {
    const id = pendingId('Ashler', 'Ashlr.AI');
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    expect(pendingId('  ashler ', 'ASHLR.AI')).toBe(id);
    expect(pendingId('ash   ler', 'Ashlr.AI')).toBe(pendingId('ash ler', 'Ashlr.AI'));
  });

  it('tells apart the two directions and different pairs', () => {
    expect(pendingId('a', 'b')).not.toBe(pendingId('b', 'a'));
    expect(pendingId('ab', 'c')).not.toBe(pendingId('a', 'bc'));
  });
});

describe('alreadyKnown: nothing to review when the lexicon does it already', () => {
  it('is true for an alias of that term, in any case', () => {
    expect(alreadyKnown(lexicon, 'ashler', 'Ashlr.AI')).toBe(true);
    expect(alreadyKnown(lexicon, ' ASHLAR ', 'ashlr.ai')).toBe(true);
  });

  it('is true when heard is already the canonical in another case', () => {
    expect(alreadyKnown(lexicon, 'ashlr.ai', 'Ashlr.AI')).toBe(true);
  });

  it('is false for a new alias, a different target, or the reverse direction', () => {
    expect(alreadyKnown(lexicon, 'Ashley', 'Ashlr.AI')).toBe(false);
    expect(alreadyKnown(lexicon, 'Ashler', 'Other')).toBe(false);
    expect(alreadyKnown(lexicon, 'Ashlr.AI', 'Ashler')).toBe(false);
  });
});

describe('pendingPathFor', () => {
  it('sits beside the global lexicon file', () => {
    const global = path.join(path.sep, 'cfg', 'lexicon', 'lexicon.yaml');
    expect(pendingPathFor(global)).toBe(path.join(path.dirname(global), PENDING_FILE_NAME));
    expect(PENDING_FILE_NAME).toBe('pending-aliases.yaml');
  });
});
