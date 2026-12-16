import { mkdtempSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { importLexicon } from '../src/core/importers/index.js';
import { exportLexiconWithNotes } from '../src/core/exporters/index.js';
import { harvestReport } from '../src/core/harvest.js';
import { getImportSource } from '../src/core/import-sources.js';
import { readLexiconFile } from '../src/core/store.js';
import { mergeHookIntoSettings } from '../src/cli/claude-settings.js';
import { ensureModel } from '../src/voice/models.js';
import { fail, ownNextStep } from '../src/cli/io.js';
import type { IO } from '../src/cli/args.js';

function capture(): { io: IO; err: string[] } {
  const err: string[] = [];
  return { io: { stdout: () => undefined, stderr: (s: string) => err.push(s) } as IO, err };
}

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (e) {
    return e;
  }
  throw new Error('expected a throw');
}

async function caughtAsync(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
}

/** Every failure prints exactly two lines (what happened, what to do) and no stack. */
function expectActionable(e: unknown, step: RegExp): void {
  expect(ownNextStep(e)).toMatch(step);
  const { io, err } = capture();
  expect(fail(io, e)).toBe(1);
  expect(err).toHaveLength(2);
  expect(err[1]).toMatch(step);
  expect(err.join('')).not.toMatch(/\n\s+at /);
}

describe('user-visible failures carry what happened, why and the command to fix it', () => {
  it('unknown import format', () => {
    expectActionable(caught(() => importLexicon('a,b', 'nope' as never)), /--format auto/);
  });

  it('non-UTF-8 import', () => {
    expectActionable(caught(() => importLexicon('Ashlr.AI,Ash�ler\n', 'csv')), /iconv .*UTF-8/);
  });

  it('unknown export format', () => {
    expectActionable(caught(() => exportLexiconWithNotes({ version: 1, terms: [] } as never, 'nope' as never)), /lexicon export claude-md/);
  });

  it('harvest of a path that is not a directory', async () => {
    expectActionable(await caughtAsync(() => harvestReport('/definitely/not/here')), /lexicon harvest \./);
  });

  it('unknown import source', () => {
    expectActionable(caught(() => getImportSource('nope')), /lexicon import --guided --sources /);
  });

  it('lexicon path that is a directory', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'lex-errmsg-'));
    expectActionable(await caughtAsync(() => readLexiconFile(dir, 'global')), /LEXICON_PATH.*lexicon doctor/);
  });

  it('Claude settings whose hooks are the wrong shape', () => {
    expectActionable(caught(() => mergeHookIntoSettings({ hooks: 'x' }, 'lexicon hook')), /lexicon install again/);
    expectActionable(caught(() => mergeHookIntoSettings({ hooks: { UserPromptSubmit: {} } }, 'lexicon hook')), /lexicon install again/);
  });

  it('whisper model that is missing', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'lex-errmsg-'));
    const e = await caughtAsync(() => ensureModel(path.join(dir, 'missing.bin'), { modelsDir: dir } as never));
    expectActionable(e, /lexicon voice --model base\.en/);
  });
});
