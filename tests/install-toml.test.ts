import { describe, expect, it } from 'vitest';
import { CODEX_TABLE, codexBlock, codexServerElsewhere, isBlankOrComment, isTomlTableHeader, upsertTomlKeys } from '../src/cli/cmd-install.js';

describe('isTomlTableHeader', () => {
  const h = 'mcp_servers.lexicon';
  it('matches however the key is spelled', () => {
    for (const l of ['[mcp_servers.lexicon]', '  [mcp_servers."lexicon"]', "[ mcp_servers . 'lexicon' ]", '[mcp_servers.lexicon] # note']) {
      expect(isTomlTableHeader(l, h), l).toBe(true);
    }
  });
  it('does not match other tables, arrays of tables, keys or junk after the bracket', () => {
    for (const l of ['[mcp_servers.other]', '[[mcp_servers.lexicon]]', 'mcp_servers.lexicon = 1', '[mcp_servers.lexicon] x', '[mcp_servers.lexicon.env]', '[mcp_servers]', '']) {
      expect(isTomlTableHeader(l, h), l).toBe(false);
    }
  });
  it('matches sub-tables only with orSubTable', () => {
    expect(isTomlTableHeader('[mcp_servers.lexicon.env]', h, { orSubTable: true })).toBe(true);
    expect(isTomlTableHeader('[mcp_servers.lexicon]', h, { orSubTable: true })).toBe(true);
    expect(isTomlTableHeader('[mcp_servers.lexicons]', h, { orSubTable: true })).toBe(false);
    expect(isTomlTableHeader('[[mcp_servers.lexicon.env]]', h, { orSubTable: true })).toBe(false);
  });
});

describe('codexServerElsewhere', () => {
  it('is quiet for a file with no lexicon server or only its own table', () => {
    expect(codexServerElsewhere('')).toBeUndefined();
    expect(codexServerElsewhere('model = "x"\n[mcp_servers.other]\ncommand = "a"\n')).toBeUndefined();
    expect(codexServerElsewhere(`${codexBlock({ command: 'node', args: ['s.js'], env: { A: 'b' } })}\n[mcp_servers.lexicon.env]\nX = "1"\n`)).toBeUndefined();
  });
  it('reports an inline table under [mcp_servers] with its line', () => {
    expect(codexServerElsewhere('[mcp_servers]\nlexicon = { command = "x" }\n')).toMatch(/inline table.*line 2/);
  });
  it('reports dotted keys under [mcp_servers] and in the root table', () => {
    expect(codexServerElsewhere('[mcp_servers]\nlexicon.command = "x"\n')).toMatch(/dotted keys under \[mcp_servers\] on line 2/);
    expect(codexServerElsewhere('mcp_servers.lexicon.command = "x"\n')).toMatch(/dotted keys in the root table on line 1/);
  });
  it('reports an array of tables and an inline mcp_servers', () => {
    expect(codexServerElsewhere('[[mcp_servers.lexicon]]\n')).toMatch(/array of tables.*line 1/);
    expect(codexServerElsewhere('mcp_servers = { a = 1 }\n')).toMatch(/inline table on line 1/);
  });
  it('ignores comments and other servers', () => {
    expect(codexServerElsewhere('# mcp_servers.lexicon.command = "x"\n[mcp_servers]\nother = { command = "y" }\n')).toBeUndefined();
  });
});

describe('upsertTomlKeys', () => {
  const base = '[mcp_servers.lexicon]\ncommand = "node"\n# keep me\n\n[other]\nx = 1\n';
  it('adds a missing key after the last key line, keeping comments and other tables', () => {
    const r = upsertTomlKeys(base, CODEX_TABLE, { startup_timeout_sec: '30' });
    expect(r.changed).toBe(true);
    expect(r.next).toBe('[mcp_servers.lexicon]\ncommand = "node"\nstartup_timeout_sec = "30"\n# keep me\n\n[other]\nx = 1\n');
  });
  it('leaves a key the user already set, quoted or not, and reports unchanged', () => {
    for (const k of ['command = "mine"', '"command" = "mine"']) {
      const text = `[mcp_servers.lexicon]\n${k}\n`;
      expect(upsertTomlKeys(text, CODEX_TABLE, { command: 'node' })).toEqual({ next: text, changed: false });
    }
  });
  it('does not treat a same-named key in another table as set', () => {
    const text = '[mcp_servers.lexicon]\nargs = []\n[other]\ncommand = "x"\n';
    expect(upsertTomlKeys(text, CODEX_TABLE, { command: 'node' }).next).toBe('[mcp_servers.lexicon]\nargs = []\ncommand = "node"\n[other]\ncommand = "x"\n');
  });
  it('finds a quoted header and throws when the table is absent', () => {
    expect(upsertTomlKeys('[mcp_servers."lexicon"]\na = 1\n', CODEX_TABLE, { b: 'c' }).next).toBe('[mcp_servers."lexicon"]\na = 1\nb = "c"\n');
    expect(() => upsertTomlKeys('[x]\n', CODEX_TABLE, { b: 'c' })).toThrow(/not found/);
  });
});

describe('codexBlock / isBlankOrComment', () => {
  it('escapes quotes and backslashes in TOML strings', () => {
    const b = codexBlock({ command: 'C:\\n "x"', args: ['a"b'], env: { K: 'v"' } });
    expect(b).toContain('command = "C:\\\\n \\"x\\""');
    expect(b).toContain('args = ["a\\"b"]');
    expect(b).toContain('env = { K = "v\\"" }');
  });
  it('classifies blank and comment lines', () => {
    expect(['', '   ', '# c', '  # c'].every(isBlankOrComment)).toBe(true);
    expect(['a = 1', '[t]', 'a = 1 # c'].some(isBlankOrComment)).toBe(false);
  });
});
