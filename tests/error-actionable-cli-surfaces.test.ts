/**
 * Actionable recovery commands across CLI, serve, install/uninstall, pack,
 * remove/harvest/normalize/suggest/review, voice and clipboard paste failures.
 * Each failure says what happened, why, and the exact command to fix it, with
 * no stack trace unless --debug or LEXICON_DEBUG=1 is set.
 */
import { promises as fs, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_NEXT_STEP } from '../src/cli/args.js';
import { resolveCliEntry } from '../src/cli/cli-entry.js';
import { runInstall } from '../src/cli/cmd-install.js';
import { runPackAdd } from '../src/cli/cmd-pack.js';
import { runHarvestInteractive, runReview } from '../src/cli/cmd-review.js';
import { runServe } from '../src/cli/cmd-serve.js';
import { runSuggest } from '../src/cli/cmd-suggest.js';
import { runUninstall } from '../src/cli/cmd-uninstall.js';
import { runHarvest, runNormalize, runRemove } from '../src/cli/commands.js';
import { PROJECT_TRUST_NEXT_STEP } from '../src/cli/io.js';
import { runClipboardOnce } from '../src/daemon/clipboard.js';
import { ensureServeConfig } from '../src/serve/config.js';
import { actionableError, nextStepOf } from '../src/util/errors.js';
import { ensureModel, modelsDir } from '../src/voice/models.js';
import { MissingToolError, TranscribeInterruptedError } from '../src/voice/transcribe.js';
import { EXIT_ERROR, EXIT_MISSING_TOOL, runVoice } from '../src/voice/voice.js';
import { ProjectTrustError } from '../src/core/store.js';
import type { Prompter } from '../src/cli/prompt.js';
import { makeIO } from './helpers.js';

let tmp: string;
let globalPath: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-errmsg-surfaces-')));
  globalPath = path.join(tmp, 'cfg', 'lexicon.yaml');
  await fs.mkdir(path.dirname(globalPath), { recursive: true });
  vi.stubEnv('LEXICON_PATH', globalPath);
  vi.stubEnv('LEXICON_DEBUG', '');
  vi.stubEnv('LEXICON_TRUST_ALL', '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function makeUntrustedProject(): Promise<{ repo: string; projectPath: string }> {
  const repo = path.join(tmp, 'repo');
  await fs.mkdir(path.join(repo, '.git'), { recursive: true });
  const projectPath = path.join(repo, '.lexicon.yaml');
  await fs.writeFile(projectPath, 'version: 1\nterms:\n  - canonical: Ashlr.AI\n    aliases: [Ashler]\n');
  return { repo, projectPath };
}

describe('serve config and login-service --json failures', () => {
  it('invalid serve.json carries a real nextStep in ensureServeConfig and serve --show/--install --json', async () => {
    const servePath = path.join(path.dirname(globalPath), 'serve.json');
    await fs.writeFile(servePath, '{bad');

    const caught = await ensureServeConfig({ globalPath }).catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(`${servePath} is not valid JSON`);
    expect(nextStepOf(caught)).toContain('lexicon serve --pair');

    const showIo = makeIO();
    expect(await runServe({ show: true, json: true, globalPath }, showIo, { home: tmp })).toBe(1);
    const showDoc = JSON.parse(showIo.out) as { ok: boolean; error: string; nextStep: string };
    expect(showDoc.ok).toBe(false);
    expect(showDoc.error).toContain('is not valid JSON');
    expect(showDoc.nextStep).toContain('lexicon serve --pair');
    expect(showDoc.nextStep).not.toBe(DEFAULT_NEXT_STEP);
    expect(showIo.err).not.toMatch(/\n\s+at /);

    // Regression: runServeServiceJson used to overwrite doc.error with the second
    // `lexicon:` line (the nextStep) and drop the real nextStep.
    const cliFile = path.join(tmp, 'fake-cli.js');
    await fs.writeFile(cliFile, '// fake\n');
    const installIo = makeIO();
    expect(await runServe({ install: true, json: true, globalPath }, installIo, { platform: 'linux', home: tmp, env: {}, cliPath: cliFile })).toBe(1);
    const installDoc = JSON.parse(installIo.out) as { ok: boolean; error: string; nextStep: string };
    expect(installDoc.ok).toBe(false);
    expect(installDoc.error).toContain('is not valid JSON');
    expect(installDoc.nextStep).toContain('lexicon serve --pair');
    expect(installDoc.nextStep).not.toContain('fix the problem in error');
    expect(installIo.err).not.toMatch(/\n\s+at /);
  });

  it('resolveCliEntry and serve --install/--uninstall --json carry concrete next steps', async () => {
    const emptyDir = path.join(tmp, 'no-pkg');
    await fs.mkdir(emptyDir, { recursive: true });
    let err: unknown;
    try {
      resolveCliEntry({ moduleUrl: pathToFileURL(path.join(emptyDir, 'x.js')).href, env: { PATH: emptyDir } });
    } catch (e) {
      err = e;
    }
    expect(nextStepOf(err)).toContain('npm run build');
    expect(nextStepOf(err)).toContain('LEXICON_CLI');

    const missingInstall = makeIO();
    expect(
      await runServe({ install: true, json: true, globalPath }, missingInstall, {
        platform: 'linux',
        home: tmp,
        env: {},
        cliPath: path.join(tmp, 'missing-cli.js'),
      }),
    ).toBe(1);
    const blockedDoc = JSON.parse(missingInstall.out) as { ok: boolean; error: string; nextStep: string };
    expect(blockedDoc.ok).toBe(false);
    expect(blockedDoc.error).toContain('refusing to install the login service');
    expect(blockedDoc.nextStep).toContain('npm run build');
    expect(blockedDoc.nextStep).toContain('lexicon serve --install');

    const unsupportedUninstall = makeIO();
    expect(await runServe({ uninstall: true, json: true, globalPath }, unsupportedUninstall, { platform: 'freebsd', home: tmp, env: {} })).toBe(1);
    const unsupportedDoc = JSON.parse(unsupportedUninstall.out) as { ok: boolean; error: string; nextStep: string };
    expect(unsupportedDoc.ok).toBe(false);
    expect(unsupportedDoc.error).toContain('not supported on freebsd');
    expect(unsupportedDoc.nextStep).toContain('lexicon serve');
  });
});

describe('install, uninstall and pack add preserve actionable steps and --debug stacks', () => {
  it('install --json and uninstall --json keep ownNextStep/systemErrorHint and gate stacks on LEXICON_DEBUG=1', async () => {
    const settingsDir = path.join(tmp, '.claude');
    await fs.mkdir(settingsDir, { recursive: true });
    await fs.writeFile(path.join(settingsDir, 'settings.json'), '{"hooks": "broken"}');
    const claudeDeps = {
      platform: 'darwin' as const,
      env: { PATH: '', CLAUDE_CONFIG_DIR: settingsDir },
      cliDir: path.join(tmp, 'dist', 'cli'),
      exec: () => 'lexicon: ok',
    };

    const installIo = makeIO();
    expect(await runInstall('claude', { home: tmp, cwd: tmp, apply: true, json: true }, installIo, claudeDeps)).toBe(1);
    const installDoc = JSON.parse(installIo.out) as { ok: boolean; error: string; nextStep: string };
    expect(installDoc.ok).toBe(false);
    expect(installDoc.nextStep).toContain('lexicon install again');
    expect(installDoc.nextStep).not.toContain('fix the problem in error');
    expect(installIo.err).not.toMatch(/\n\s+at /);

    // A directory where codex config.toml lives fails with EISDIR (systemErrorHint).
    const codexFile = path.join(tmp, '.codex', 'config.toml');
    await fs.mkdir(codexFile, { recursive: true });
    const uninstallIo = makeIO();
    expect(await runUninstall('codex', { home: tmp, cwd: tmp, json: true }, uninstallIo, { env: { PATH: '' } })).toBe(1);
    const uninstallDoc = JSON.parse(uninstallIo.out) as { ok: boolean; error: string; nextStep: string };
    expect(uninstallDoc.ok).toBe(false);
    expect(uninstallDoc.nextStep).toContain('directory');
    expect(uninstallDoc.nextStep).not.toContain('fix the problem in error');
    expect(uninstallIo.err).not.toMatch(/\n\s+at /);

    vi.stubEnv('LEXICON_DEBUG', '1');
    const debugIo = makeIO();
    expect(await runUninstall('codex', { home: tmp, cwd: tmp, json: true }, debugIo, { env: { PATH: '' } })).toBe(1);
    expect(debugIo.err).toMatch(/\n\s+at /);
  });

  it('pack add --project on an untrusted project lexicon prints PROJECT_TRUST_NEXT_STEP on stderr and in JSON', async () => {
    const { repo } = await makeUntrustedProject();
    const io = makeIO();
    expect(await runPackAdd(['developer'], { cwd: repo, project: true, json: true, globalPath }, io)).toBe(1);
    const doc = JSON.parse(io.out) as { ok: boolean; error: string; nextStep: string };
    expect(doc.ok).toBe(false);
    expect(doc.nextStep).toBe(PROJECT_TRUST_NEXT_STEP);
    expect(io.err).toContain(`lexicon: ${PROJECT_TRUST_NEXT_STEP}\n`);
    expect(io.err).not.toMatch(/\n\s+at /);
  });
});

describe('remove, harvest, normalize, suggest and review errors name recovery steps', () => {
  it('remove and remove --alias on an untrusted project lexicon name lexicon trust on stderr and in JSON', async () => {
    const { repo } = await makeUntrustedProject();

    const removeIo = makeIO();
    expect(await runRemove('Ashlr.AI', { cwd: repo }, removeIo)).toBe(1);
    expect(removeIo.err).toContain(`lexicon: ${PROJECT_TRUST_NEXT_STEP}\n`);
    expect(removeIo.err).not.toMatch(/\n\s+at /);

    const aliasIo = makeIO();
    expect(await runRemove('Ashlr.AI', { cwd: repo, alias: 'Ashler', json: true }, aliasIo)).toBe(1);
    const doc = JSON.parse(aliasIo.out) as { ok: boolean; error: string; nextStep: string };
    expect(doc.ok).toBe(false);
    expect(doc.nextStep).toBe(PROJECT_TRUST_NEXT_STEP);
    expect(doc.nextStep).not.toBe(DEFAULT_NEXT_STEP);
    expect(aliasIo.err).toContain(`lexicon: ${PROJECT_TRUST_NEXT_STEP}\n`);
    expect(aliasIo.err).not.toMatch(/\n\s+at /);
  });

  it('harvest --add on an untrusted project lexicon prints the trust step on stderr too', async () => {
    const { repo, projectPath } = await makeUntrustedProject();
    const io = makeIO();
    expect(await runHarvest(repo, { add: true, yes: true, globalPath }, io, { isInteractive: () => false })).toBe(1);
    expect(io.err).toContain(`lexicon: review ${projectPath} and run lexicon trust, then run lexicon harvest --add again\n`);
    expect(io.err).not.toMatch(/\n\s+at /);
  });

  it('normalize with a broken lexicon names lexicon edit on stderr and in JSON while keeping the text', async () => {
    await fs.writeFile(globalPath, 'version: 1\nterms: [\n');
    const textIo = makeIO();
    expect(await runNormalize(['ping ashler'], { cwd: tmp }, textIo)).toBe(1);
    expect(textIo.out).toBe('ping ashler\n');
    expect(textIo.err).toContain('lexicon edit');
    expect(textIo.err).toContain('no corrections were applied');
    expect(textIo.err).not.toMatch(/\n\s+at /);

    const jsonIo = makeIO();
    expect(await runNormalize(['ping ashler'], { cwd: tmp, json: true }, jsonIo)).toBe(1);
    const doc = JSON.parse(jsonIo.out) as { ok: boolean; output: string; nextStep: string };
    expect(doc.ok).toBe(false);
    expect(doc.output).toBe('ping ashler');
    expect(doc.nextStep).toContain('lexicon edit');
  });

  it('suggest --yes --json surfaces systemErrorHint on both JSON and stderr, and text mode prints PROJECT_TRUST_NEXT_STEP', async () => {
    const suggestions = [{ kind: 'term' as const, canonical: 'Ashlr.AI', aliases: ['Ashler'], confidence: 0.95, count: 3, scope: 'global' as const, path: globalPath, reason: 'seen 3x', evidence: ['README.md'] }];
    const loaded = {
      global: { path: globalPath, scope: 'global' as const, lexicon: { version: 1 as const, terms: [] }, exists: true },
      merged: { version: 1 as const, terms: [] },
    };

    const fullIo = makeIO();
    expect(
      await runSuggest(
        { cwd: tmp, yes: true, json: true, globalPath },
        fullIo,
        {
          loadLexicon: async () => loaded,
          suggest: async () => suggestions,
          listPending: async () => ({ file: path.join(tmp, 'pending.yaml'), entries: [] }),
          addTerms: async () => {
            throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
          },
        },
      ),
    ).toBe(1);
    const doc = JSON.parse(fullIo.out) as { ok: boolean; error: string; nextStep: string };
    expect(doc.ok).toBe(false);
    expect(doc.nextStep).toContain('df -h');
    expect(fullIo.err).toContain('df -h');
    expect(fullIo.err).not.toMatch(/\n\s+at /);

    const trustIo = makeIO();
    expect(
      await runSuggest(
        { cwd: tmp, yes: true, globalPath },
        trustIo,
        {
          loadLexicon: async () => loaded,
          suggest: async () => suggestions,
          listPending: async () => ({ file: path.join(tmp, 'pending.yaml'), entries: [] }),
          addTerms: async () => {
            throw new ProjectTrustError(path.join(tmp, '.lexicon.yaml'), 'untrusted');
          },
        },
      ),
    ).toBe(1);
    expect(trustIo.err).toContain(`lexicon: ${PROJECT_TRUST_NEXT_STEP}\n`);
  });

  it('review and harvest --interactive print PROJECT_TRUST_NEXT_STEP for untrusted project lexicons', async () => {
    const { repo } = await makeUntrustedProject();
    const prompter: Prompter = { ask: async () => 'q', confirm: async () => false, choose: async () => [], close: () => undefined };

    const reviewIo = makeIO();
    expect(await runReview({ cwd: repo, project: true, globalPath }, reviewIo, prompter)).toBe(1);
    expect(reviewIo.err).toContain(`lexicon: ${PROJECT_TRUST_NEXT_STEP}\n`);
    expect(reviewIo.err).not.toMatch(/\n\s+at /);

    const harvestIo = makeIO();
    expect(
      await runHarvestInteractive(
        [{ canonical: 'NewTerm', category: 'brand', count: 3, suggestedAliases: ['New Turn'], evidence: ['README.md'], source: 'harvest:repo' }],
        { cwd: repo, globalPath },
        harvestIo,
        prompter,
      ),
    ).toBe(1);
    expect(harvestIo.err).toContain(`lexicon: ${PROJECT_TRUST_NEXT_STEP}\n`);
  });
});

describe('voice and clipboard paste failures carry actionable steps on stderr and JSON', () => {
  it('modelsDir and ensureModel download failures attach nextStepOf', async () => {
    let dirErr: unknown;
    try {
      modelsDir(globalPath, { LEXICON_WHISPER_MODELS: 'relative-dir' });
    } catch (e) {
      dirErr = e;
    }
    expect(nextStepOf(dirErr)).toContain('LEXICON_WHISPER_MODELS');

    const err404 = await ensureModel('small.en', {
      globalPath,
      env: {},
      fallbackDirs: [],
      log: () => undefined,
      progress: () => undefined,
      download: async () => {
        throw Object.assign(new Error('download failed: 404 Not Found'), { status: 404 });
      },
    }).catch((e: unknown) => e);
    expect(nextStepOf(err404)).toContain('lexicon voice --model base.en');

    const errFull = await ensureModel('small.en', {
      globalPath,
      env: {},
      fallbackDirs: [],
      log: () => undefined,
      progress: () => undefined,
      download: async () => {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      },
    }).catch((e: unknown) => e);
    expect(nextStepOf(errFull)).toContain('df -h');

    const ctrl = new AbortController();
    ctrl.abort();
    const errAbort = await ensureModel('small.en', {
      globalPath,
      env: {},
      fallbackDirs: [],
      signal: ctrl.signal,
      log: () => undefined,
      progress: () => undefined,
      download: async () => {
        throw new Error('aborted');
      },
    }).catch((e: unknown) => e);
    expect(nextStepOf(errAbort)).toContain('lexicon voice --model small.en');
  });

  it('runVoice prints next steps on stderr for modified models, clipboard failures, missing whisper, interrupts, and unexpected throws', async () => {
    const models = path.join(path.dirname(globalPath), 'models');
    await fs.mkdir(models, { recursive: true });
    const modelFile = path.join(models, 'ggml-base.en.bin');
    await fs.writeFile(modelFile, Buffer.concat([Buffer.from('lmgg'), Buffer.from('x')]));
    await fs.writeFile(`${modelFile}.sha256.json`, JSON.stringify({ version: 1, sha256: '0'.repeat(64), size: 1, mtimeMs: 0 }));

    const binDir = path.join(tmp, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, 'ffmpeg'), '#!/bin/sh\n');
    await fs.writeFile(path.join(binDir, 'whisper-cli'), '#!/bin/sh\n');
    await fs.chmod(path.join(binDir, 'ffmpeg'), 0o755);
    await fs.chmod(path.join(binDir, 'whisper-cli'), 0o755);
    // PATH lookup follows the host: Windows only finds PATHEXT names (ffmpeg.cmd).
    if (process.platform === 'win32') {
      await fs.writeFile(path.join(binDir, 'ffmpeg.cmd'), '@echo off\r\n');
      await fs.writeFile(path.join(binDir, 'whisper-cli.cmd'), '@echo off\r\n');
    }

    const baseDeps = {
      platform: 'darwin' as const,
      env: { PATH: binDir },
      globalPath,
      tmpDir: tmp,
      modelFallbackDirs: [] as string[],
      exec: async (cmd: string) => {
        if (cmd.includes('whisper')) return { code: 0, stdout: 'hello world\n', stderr: '' };
        return { code: 0, stdout: '', stderr: '[AVFoundation indev @ 0] AVFoundation audio devices:\n[AVFoundation indev @ 0] [0] Built-in Mic\n' };
      },
      spawn: (_cmd: string, args: readonly string[]) => {
        const wav = args.at(-1)!;
        const header = Buffer.alloc(44 + 3200);
        header.write('RIFF', 0);
        header.writeUInt32LE(header.length - 8, 4);
        header.write('WAVEfmt ', 8);
        header.writeUInt32LE(16, 16);
        header.writeUInt16LE(1, 20);
        header.writeUInt16LE(1, 22);
        header.writeUInt32LE(16000, 24);
        header.writeUInt32LE(32000, 28);
        header.writeUInt16LE(2, 32);
        header.writeUInt16LE(16, 34);
        header.write('data', 36);
        header.writeUInt32LE(3200, 40);
        writeFileSync(wav, header);
        return { pid: 12345, exited: Promise.resolve(0), kill: () => true, stderr: () => '' };
      },
      waitForStop: async () => 'enter' as const,
      isAlive: () => false,
    };

    // 1. Modified model: stderr now prints the delete recovery step too.
    const modIo = makeIO();
    expect(await runVoice({ quiet: true }, modIo, baseDeps)).toBe(EXIT_ERROR);
    expect(modIo.err).toContain(`delete ${modelFile} to download it again`);
    expect(modIo.err).not.toMatch(/\n\s+at /);

    // Restore valid model file (no mismatch sidecar) for transcription tests.
    await fs.rm(`${modelFile}.sha256.json`, { force: true });

    // 2. TranscribeInterruptedError: stderr prints the rerun next step.
    const intIo = makeIO();
    expect(
      await runVoice({ quiet: true }, intIo, {
        ...baseDeps,
        exec: async (cmd: string) => {
          if (cmd.includes('whisper')) throw new TranscribeInterruptedError();
          return baseDeps.exec(cmd);
        },
      }),
    ).toBe(EXIT_ERROR);
    expect(intIo.err).toContain('run lexicon voice again to record anew');

    // 3. MissingToolError during transcription: message already carries install hint, --json carries nextStep.
    const missIo = makeIO();
    expect(
      await runVoice({ quiet: true, json: true }, missIo, {
        ...baseDeps,
        exec: async (cmd: string) => {
          if (cmd.includes('whisper')) throw new MissingToolError('whisper-cli', 'brew install whisper-cpp');
          return baseDeps.exec(cmd);
        },
      }),
    ).toBe(EXIT_MISSING_TOOL);
    expect(missIo.err).toContain('Install it: brew install whisper-cpp');
    expect(JSON.parse(missIo.out)).toMatchObject({ ok: false, code: EXIT_MISSING_TOOL, nextStep: expect.stringContaining('install:') });

    // 4. Clipboard copy failure: stderr prints the nextStep (preferring nextStepOf(e)).
    const copyIo = makeIO();
    expect(
      await runVoice({ quiet: true, copy: true }, copyIo, {
        ...baseDeps,
        clipboardWrite: async () => {
          throw actionableError('pbcopy failed', 'run lexicon daemon --which to check the clipboard tool');
        },
      }),
    ).toBe(EXIT_ERROR);
    expect(copyIo.err).toContain('run lexicon daemon --which to check the clipboard tool');

    // 5. Unexpected actionableError in transcribeFailed and runReported: nextStep on stderr & JSON, stack only under LEXICON_DEBUG=1.
    const boomIo = makeIO();
    expect(
      await runVoice({ quiet: true, json: true }, boomIo, {
        ...baseDeps,
        waitForStop: async () => {
          throw actionableError('audio subsystem unavailable', 'check System Settings > Sound and run lexicon voice again');
        },
      }),
    ).toBe(EXIT_ERROR);
    expect(boomIo.err).toContain('check System Settings > Sound');
    expect(boomIo.err).not.toMatch(/\n\s+at /);
    expect(JSON.parse(boomIo.out)).toMatchObject({ ok: false, nextStep: expect.stringContaining('System Settings > Sound') });

    const debugReportedIo = makeIO();
    expect(
      await runVoice({ quiet: true }, debugReportedIo, {
        ...baseDeps,
        env: { PATH: binDir, LEXICON_DEBUG: '1' },
        waitForStop: async () => {
          throw actionableError('audio subsystem unavailable', 'check System Settings > Sound');
        },
      }),
    ).toBe(EXIT_ERROR);
    expect(debugReportedIo.err).toMatch(/\n\s+at /);

    const debugTranscribeIo = makeIO();
    expect(
      await runVoice({ quiet: true }, debugTranscribeIo, {
        ...baseDeps,
        env: { PATH: binDir, LEXICON_DEBUG: '1' },
        exec: async (cmd: string) => {
          if (cmd.includes('whisper')) throw actionableError('whisper crashed', 'run lexicon voice --model base.en');
          return baseDeps.exec(cmd);
        },
      }),
    ).toBe(EXIT_ERROR);
    expect(debugTranscribeIo.err).toContain('run lexicon voice --model base.en');
    expect(debugTranscribeIo.err).toMatch(/\n\s+at /);
  });

  it('daemon --once --paste Accessibility failure carries an actionable nextStep', async () => {
    const caught = await runClipboardOnce({
      platform: 'darwin',
      paste: true,
      quiet: true,
      read: async () => 'ping ashler',
      write: async () => undefined,
      lexicon: async () => ({
        global: { path: globalPath, scope: 'global' as const, lexicon: { version: 1 as const, terms: [] }, exists: true },
        merged: { version: 1 as const, terms: [] },
      }),
      sendPaste: async () => {
        throw new Error('osascript exited 1: not allowed assistive access');
      },
    }).catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('--paste failed');
    expect(nextStepOf(caught)).toContain('Accessibility');
    expect(nextStepOf(caught)).toContain('lexicon daemon --once --paste');
  });
});
