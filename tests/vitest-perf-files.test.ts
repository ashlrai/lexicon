import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('Vitest performance files', () => {
  it('lists existing files', () => {
    const root = new URL('../', import.meta.url);
    const config = readFileSync(new URL('vitest.config.ts', root), 'utf8');
    const array = config.match(/\bconst\s+PERF_FILES\s*=\s*\[([\s\S]*?)\]/);
    expect(array, 'PERF_FILES array must exist').not.toBeNull();

    const paths = Array.from(array?.[1].matchAll(/(['"])(.*?)\1/g) ?? [], (match) => match[2]);
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) {
      expect(existsSync(new URL(path, root)), `${path} must exist`).toBe(true);
    }
  });

  // Catches: a suite on the real default expander address (it calls
  // defaultExpanderSocketPath with no arguments) running beside the rest. On
  // Windows that address is one named pipe per user, so a fake daemon there
  // answered another file's `lexicon path` with exit code 3.
  it('runs every suite on the default expander address alone, in the machine-wide project', () => {
    const root = new URL('../', import.meta.url);
    const config = readFileSync(new URL('vitest.config.ts', root), 'utf8');
    const array = config.match(/\bconst\s+MACHINE_WIDE_FILES\s*=\s*\[([\s\S]*?)\]/);
    expect(array, 'MACHINE_WIDE_FILES array must exist').not.toBeNull();
    const listed = Array.from(array?.[1].matchAll(/(['"])(.*?)\1/g) ?? [], (match) => match[2]);
    for (const path of listed) {
      expect(existsSync(new URL(path, root)), `${path} must exist`).toBe(true);
    }

    const users = (readdirSync(new URL('tests/', root), { recursive: true }) as string[])
      .map((file) => `tests/${file.split('\\').join('/')}`)
      .filter((file) => /\.test\.[cm]?[jt]s$/.test(file))
      .filter((file) => /\bdefaultExpanderSocketPath\(\s*\)/.test(readFileSync(new URL(file, root), 'utf8')))
      .sort();
    expect(users.length).toBeGreaterThan(0);
    expect(users.filter((file) => !listed.includes(file)), 'add these to MACHINE_WIDE_FILES').toEqual([]);
  });

  it('clears ambient Lexicon runtime env vars before workers start', () => {
    for (const key of [
      'LEXICON_PATH',
      'LEXICON_CWD',
      'LEXICON_TRUST_ALL',
      'LEXICON_DEBUG',
      'LEXICON_QUEUE_CORRECTIONS',
      'LEXICON_HARVEST_ROOTS',
      'LEXICON_REGISTRIES',
      'LEXICON_WHISPER_MODELS',
      'LEXICON_SERVE_LABEL',
      'CODEX_HOME',
      'GEMINI_CLI_HOME',
      'CLAUDE_CONFIG_DIR',
    ]) {
      expect(process.env[key], key).toBeUndefined();
    }
  });
});
