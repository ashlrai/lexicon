import { describe, expect, it } from 'vitest';
import { INSTALL_CLIENTS, SETUP_CLIENTS, suggestClient } from '../src/cli/client-names.js';

describe('suggestClient', () => {
  it.each([
    ['claude-code', 'claude'],
    ['Claude Code', 'claude'],
    ['claude_desktop', 'claude-desktop'],
    ['vs-code', 'vscode'],
    ['VS Code', 'vscode'],
    ['copilot', 'vscode'],
    ['gemini-cli', 'gemini'],
    ['codex-cli', 'codex'],
    ['cursr', 'cursor'],
    ['windsurff', 'windsurf'],
  ])('%s -> %s', (raw, meant) => {
    expect(suggestClient(raw, INSTALL_CLIENTS)).toBe(meant);
  });

  it('suggests nothing for a name that is not close, or too short to judge', () => {
    for (const raw of ['emacs', 'zed', 'nope', '', '---', 'x']) expect(suggestClient(raw, INSTALL_CLIENTS)).toBeUndefined();
  });

  it('only suggests clients from the list it is given', () => {
    expect(suggestClient('generik', INSTALL_CLIENTS)).toBeUndefined();
    expect(suggestClient('claude-code', SETUP_CLIENTS)).toBe('claude');
    expect(suggestClient('vs-code', ['claude'])).toBeUndefined();
  });
});
