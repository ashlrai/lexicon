/**
 * The names the CLI and agents print: which clients and dictation apps exist
 * (src/cli/client-names.ts) and how a CLI command is spelled to a user who
 * only installed the plugin (src/util/cli-hint.ts).
 */
import { describe, expect, it } from 'vitest';
import { INSTALL_CLIENTS, SETUP_APPS, SETUP_CLIENTS } from '../src/cli/client-names.js';
import { cliCommand } from '../src/util/cli-hint.js';

describe('cliCommand', () => {
  it('names both the installed CLI and the npx fallback', () => {
    expect(cliCommand('trust')).toBe('`lexicon trust` (or `npx @ashlr/lexicon trust`)');
  });

  it('passes arguments through untouched', () => {
    expect(cliCommand('remove "A B" --global')).toBe('`lexicon remove "A B" --global` (or `npx @ashlr/lexicon remove "A B" --global`)');
  });
});

describe('client names', () => {
  it('install knows the generic fallback; setup detects every other client and never generic', () => {
    expect(INSTALL_CLIENTS).toContain('generic');
    expect(SETUP_CLIENTS).not.toContain('generic');
    expect([...SETUP_CLIENTS, 'generic'].sort()).toEqual([...INSTALL_CLIENTS].sort());
  });

  it('lists no client twice, and offers a way to skip the dictation app', () => {
    expect(new Set(INSTALL_CLIENTS).size).toBe(INSTALL_CLIENTS.length);
    expect(new Set(SETUP_APPS).size).toBe(SETUP_APPS.length);
    expect(SETUP_APPS).toContain('none');
  });
});
