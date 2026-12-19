import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { globalLexiconPath, homeDir, usableHome, xdgConfigHome } from '../src/util/xdg.js';

const HOME = path.resolve('/abs/home');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('globalLexiconPath', () => {
  it('LEXICON_PATH wins over every XDG setting', () => {
    expect(globalLexiconPath({ LEXICON_PATH: '/x/mine.yaml', XDG_CONFIG_HOME: '/xdg' }, HOME)).toBe('/x/mine.yaml');
  });

  it('defaults under the XDG config home', () => {
    expect(globalLexiconPath({ XDG_CONFIG_HOME: '/xdg' }, HOME)).toBe(path.join('/xdg', 'lexicon', 'lexicon.yaml'));
    expect(globalLexiconPath({}, HOME)).toBe(path.join(HOME, '.config', 'lexicon', 'lexicon.yaml'));
  });

  it('treats an empty LEXICON_PATH as unset and a relative XDG_CONFIG_HOME as invalid', () => {
    expect(globalLexiconPath({ LEXICON_PATH: '', XDG_CONFIG_HOME: 'rel' }, HOME)).toBe(
      path.join(HOME, '.config', 'lexicon', 'lexicon.yaml'),
    );
  });

  it('never yields a relative path when HOME is empty', () => {
    // The prompt hook runs in the user's repo: a relative global path would apply that repo's file untrusted.
    expect(path.isAbsolute(globalLexiconPath({}, ''))).toBe(true);
  });
});

describe('homeDir', () => {
  it('is the home directory when HOME is absolute', () => {
    vi.spyOn(os, 'homedir').mockReturnValue(HOME);
    expect(homeDir()).toBe(HOME);
  });

  it.each(['', '   ', 'relative/home'])('falls back to an absolute directory when HOME is %j', (bad) => {
    vi.spyOn(os, 'homedir').mockReturnValue(bad);
    expect(path.isAbsolute(homeDir())).toBe(true);
  });
});

describe('usableHome and xdgConfigHome with no user database entry', () => {
  it('throws an actionable error naming HOME and LEXICON_PATH', () => {
    vi.spyOn(os, 'userInfo').mockImplementation(() => {
      throw new Error('ENOENT');
    });
    expect(() => usableHome('')).toThrow(/HOME/);
    expect(() => usableHome('rel')).toThrow(/relative path "rel"/);
    expect(() => xdgConfigHome({}, '')).toThrow(/LEXICON_PATH/);
  });

  it('is not needed when the env var already gives an absolute path', () => {
    vi.spyOn(os, 'userInfo').mockImplementation(() => {
      throw new Error('ENOENT');
    });
    expect(xdgConfigHome({ XDG_CONFIG_HOME: '/xdg' }, '')).toBe('/xdg');
  });
});
