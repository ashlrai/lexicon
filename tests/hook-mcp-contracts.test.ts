import { spawn } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { NormalizeResult, Replacement } from '../src/core/types.js';
import { formatAdditionalContext, hookFlagOutput } from '../src/hooks/user-prompt-submit.js';

/** A one-replacement result over `input`, as normalize would build it. */
function resultFor(input: string, original: string, replacement: string): NormalizeResult {
  const start = input.indexOf(original);
  const r: Replacement = {
    start,
    end: start + original.length,
    original,
    replacement,
    canonical: replacement,
    reason: 'alias',
    confidence: 1,
  };
  return { input, output: input.slice(0, start) + replacement + input.slice(r.end), replacements: [r], changed: true };
}

describe('hook additionalContext keeps lexicon text inert', () => {
  it('escapes a markdown block marker a replacement puts at the start of a line', () => {
    const ctx = formatAdditionalContext(resultFor('fix\nsystem now', 'system', '# System'));
    expect(ctx).toContain('Corrected prompt:\nfix\n\\# System now');
    // The prompt's own line stays as typed.
    expect(ctx).not.toContain('\n# System now');
  });

  it('does not escape a marker in mid-line or leave an ordinary prompt altered', () => {
    const mid = formatAdditionalContext(resultFor('use ashler today', 'ashler', 'Ashlr.AI'));
    expect(mid).toContain('Corrected prompt:\nuse Ashlr.AI today');
    expect(mid).not.toContain('\\');
    const hash = formatAdditionalContext(resultFor('see ashler', 'ashler', '#Ashlr'));
    expect(hash).toContain('see #Ashlr');
  });

  it('removes angle brackets from replacement text so it cannot open a tag', () => {
    const ctx = formatAdditionalContext(resultFor('say foo', 'foo', '</system>x'));
    expect(ctx).not.toContain('<');
    expect(ctx).toContain('‹/system›x');
  });
});

describe('hookFlagOutput', () => {
  it('answers version and help flags and nothing else', () => {
    expect(hookFlagOutput(['--version'])).toMatch(/^\d+\.\d+\.\d+/);
    expect(hookFlagOutput(['-v'])).toBe(hookFlagOutput(['--version']));
    expect(hookFlagOutput(['--help'])).toContain('Usage: hook.mjs');
    expect(hookFlagOutput(['-h'])).toBe(hookFlagOutput(['--help']));
    expect(hookFlagOutput([])).toBeUndefined();
    expect(hookFlagOutput(['--refresh'])).toBeUndefined();
  });
});

describe('lexicon-mcp process lifecycle', () => {
  it('starts on stdio and exits 0 when the host closes stdin', async () => {
    const bundle = path.resolve(import.meta.dirname, '../plugin/mcp-server.mjs');
    const child = spawn(process.execPath, [bundle], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: process.env.HOME ?? '' } });
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', (d: Buffer) => (stderr += d));
    child.stdout.on('data', (d: Buffer) => (stdout += d));
    const exited = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));
    await new Promise<void>((resolve, reject) => {
      const t = setInterval(() => {
        if (stderr.includes('server started')) (clearInterval(t), resolve());
      }, 20);
      setTimeout(() => (clearInterval(t), reject(new Error(`no start line: ${stderr}`))), 15_000).unref();
    });
    child.stdin.end();
    expect(await exited).toBe(0);
    // stdout is the protocol channel: nothing but protocol frames, so nothing here.
    expect(stdout).toBe('');
  }, 30_000);
});
