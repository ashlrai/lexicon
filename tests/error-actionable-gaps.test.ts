/**
 * The remaining user-visible failures that used to fall through to
 * "this may be a bug in lexicon" (or lost their fix text on the way out):
 * a refused flag value, an unsupported clipboard platform, a stale import
 * approval, a doctor backup path that ran out, a registry rollback that
 * could not complete, a write-back validation that IS a lexicon bug, voice
 * device errors, a failed external CLI, and a fatal MCP startup.
 * Each now says what happened, why, and the exact command or check to run;
 * stack traces stay behind --debug / LEXICON_DEBUG=1.
 */
import { mkdtempSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildNormalizeOptions } from '../src/cli/commands.js';
import { defaultExec } from '../src/cli/claude-settings.js';
import { applyFixes, planFixes } from '../src/cli/doctor-fix.js';
import { fail, ownNextStep } from '../src/cli/io.js';
import { detectClipboardBackend } from '../src/daemon/clipboard-backends.js';
import {
	cachedPackPath,
	findRegistryEntry,
	getTrustPath,
	installRegistryPack,
	loadRegistryIndex,
	registryDir,
	selectImportCandidates,
	sha256Hex,
	uninstallRegistryPack,
	writeLexiconFile,
} from '../src/core/index.js';
import { fatalReport } from '../src/mcp/server.js';
import { listAudioDevices } from '../src/voice/devices.js';
import { resolveInput } from '../src/voice/recorder.js';
import { isInputError, unexpectedErrorHint, UNEXPECTED_ERROR_NEXT_STEP } from '../src/util/errors.js';
import type { ExecResult } from '../src/voice/process.js';
import type { IO } from '../src/cli/args.js';

// A write to exactly `blockedPath.value` fails, so the registry install /
// removal can be pushed into its rollback path deterministically (a chmod-ed
// directory is not portable to Windows CI and not effective as root).
const blockedPath = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock('../src/util/atomic.js', async (importOriginal) => {
	const real = await importOriginal<typeof import('../src/util/atomic.js')>();
	return {
		...real,
		writeFileAtomic: (file: string, data: string, opts?: Parameters<typeof real.writeFileAtomic>[2]) =>
			file === blockedPath.value
				? Promise.reject(Object.assign(new Error(`simulated write failure on ${file}`), { code: 'EACCES' }))
				: real.writeFileAtomic(file, data, opts),
	};
});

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

/** An input error prints its inline fix on one line and never the bug hint. */
function expectInputError(e: unknown, message: RegExp): void {
	expect(isInputError(e)).toBe(true);
	expect(unexpectedErrorHint(e)).toBeUndefined();
	expect((e as Error).message).toMatch(message);
	const { io, err } = capture();
	expect(fail(io, e)).toBe(1);
	expect(err).toHaveLength(1);
	expect(err.join('')).not.toMatch(/bug in lexicon|\n\s+at /);
}

const okExec = async (): Promise<ExecResult> => ({ code: 0, stdout: '', stderr: '' });

// A stack in stderr would break every two-line assertion; keep it off here.
beforeEach(() => vi.stubEnv('LEXICON_DEBUG', ''));
afterEach(() => vi.unstubAllEnvs());

describe('usage and environment errors carry their own fix, not the bug hint', () => {
	it('a --min-confidence outside 0..1 names the accepted range', () => {
		expectActionable(caught(() => buildNormalizeOptions({ minConfidence: '2' })), /pass a value from 0 to 1/);
		expectActionable(caught(() => buildNormalizeOptions({ minConfidence: 'abc' })), /pass a value from 0 to 1/);
		expectActionable(caught(() => buildNormalizeOptions({ minConfidence: '' })), /pass a value from 0 to 1/);
		expect(buildNormalizeOptions({ minConfidence: '0.5' })).toEqual({ minConfidence: 0.5 });
	});

	it('an unsupported clipboard platform names --backend and the normalize fallback', async () => {
		const e = await caughtAsync(() =>
			detectClipboardBackend('haiku', {}, async () => false, async () => ''));
		expectActionable(e, /--backend.*lexicon normalize/s);
	});

	it('a stale import approval is an input error, not a bug', () => {
		// Its own step (how to preview again), so neither the generic one nor the bug hint.
		expectActionable(
			caught(() => selectImportCandidates([], ['deadbeef'])),
			/lexicon import --guided --sources <list> --json/,
		);
	});

	it('a --device index no listed device has is an input error naming --list-devices', async () => {
		const e = await caughtAsync(() =>
			resolveInput({
				platform: 'darwin',
				ffmpeg: 'ffmpeg',
				exec: okExec,
				device: '7',
				devices: [{ index: 0, name: 'Built-in Microphone', id: ':0', backend: 'avfoundation' }],
			}));
		expectInputError(e, /no audio input device has index 7.*--list-devices/s);
	});

	it('an empty dshow device list is an input error naming --device', async () => {
		const e = await caughtAsync(() =>
			resolveInput({ platform: 'win32', ffmpeg: 'ffmpeg', exec: okExec, devices: [] }));
		expectInputError(e, /no dshow audio input device found.*--device/s);
	});

	it('a failed audio-device lookup names the audio server and the --device bypass', async () => {
		const exec = async (bin: string): Promise<ExecResult> => {
			if (bin === 'arecord') throw new Error('spawn arecord ENOENT');
			return { code: 1, stdout: '', stderr: 'no pulse demuxer' };
		};
		const e = await caughtAsync(() =>
			listAudioDevices({ platform: 'linux', ffmpeg: 'ffmpeg', exec, failWhenLookupsFail: true }));
		expectActionable(e, /audio server|--device <name>/);
	});

	it('a failing external CLI names rerunning it, not a lexicon bug report', () => {
		const e = caught(() =>
			defaultExec(process.execPath, ['-e', 'process.stderr.write("mcp server lexicon already exists in user config");process.exit(3)']));
		expectActionable(e, /run the failed command yourself/);
		expect((e as Error).message).toContain('mcp server lexicon already exists');
		expect((e as Error).message).not.toMatch(/bug in lexicon/);
	});

	it('a write-back validation failure reports itself as a lexicon bug with the report step', async () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), 'lex-errmsg-wb-'));
		try {
			const file = path.join(dir, 'lexicon.yaml');
			const e = await caughtAsync(() =>
				writeLexiconFile({
					path: file,
					scope: 'global',
					exists: false,
					// Schema-valid TypeScript, schema-invalid YAML: an empty canonical
					// makes the parse-back refuse the file our own serializer wrote.
					lexicon: { version: 1, terms: [{ canonical: '', aliases: ['x'] }] },
				}));
			expect((e as Error).message).toMatch(/Refusing to write lexicon/);
			expect(isInputError(e)).toBe(false);
			expect(unexpectedErrorHint(e)).toBe(UNEXPECTED_ERROR_NEXT_STEP);
			const { io, err } = capture();
			expect(fail(io, e)).toBe(1);
			expect(err[1]).toMatch(/report it at/);
			expect(err.join('')).not.toMatch(/\n\s+at /);
			await expect(fs.stat(file)).rejects.toThrow();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it('a fatal MCP startup prints a doctor step instead of a stack by default', () => {
		const lines = fatalReport(new Error('transport broke'), ['node', 'lexicon-mcp'], {});
		expect(lines).toHaveLength(2);
		expect(lines[0]).toBe('fatal: transport broke');
		expect(lines[1]).toMatch(/lexicon doctor/);
		expect(lines.join('\n')).not.toMatch(/\n\s+at /);
	});

	it('the fatal MCP report shows the stack only under --debug or LEXICON_DEBUG=1', () => {
		const boom = new Error('boom');
		expect(fatalReport(boom, ['node', 'x', '--debug'], {})[1]).toMatch(/\n\s+at /);
		expect(fatalReport(boom, ['node', 'x'], { LEXICON_DEBUG: '1' })[1]).toMatch(/\n\s+at /);
		expect(fatalReport(boom, ['node', 'x', 'call', '--', '--debug'], {})).toHaveLength(2);
	});
});

// ---------------------------------------------------------------------------
// Registry rollback and doctor-fix backup exhaustion: the failure paths that
// used to land as bare (Aggregate)Errors with the wrong hint.
// ---------------------------------------------------------------------------

const PACK = `name: cardiology
title: Cardiology terms
description: Heart words.
version: 1
author: example
homepage: https://example.com/cardiology
terms:
  - canonical: Metoprolol
    aliases: [metoprolol, metropolol]
    category: brand
  - canonical: Echocardiogram
    aliases: [echocardiogram]
    category: product
`;

describe('registry rollback failures name the files and the check', () => {
	let dir: string;
	let globalPath: string;
	let indexPath: string;

	beforeEach(async () => {
		vi.stubEnv('LEXICON_DEBUG', '');
		dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-rollback-')));
		globalPath = path.join(dir, 'lexicon.yaml');
		indexPath = path.join(dir, 'index.yaml');
		await fs.writeFile(path.join(dir, 'cardiology.yaml'), PACK);
		await fs.writeFile(indexPath, [
			'version: 1',
			'packs:',
			'  - author: example',
			'    name: cardiology',
			'    title: Cardiology terms',
			'    description: Heart words.',
			'    version: "1"',
			'    terms: 2',
			'    aliases: 3',
			`    checksum: ${sha256Hex(Buffer.from(PACK))}`,
			'    url: ./cardiology.yaml',
			'',
		].join('\n'));
	});

	afterEach(async () => {
		blockedPath.value = undefined;
		vi.unstubAllEnvs();
		await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});

	it('an install whose rollback cannot complete names the files and lexicon doctor', async () => {
		const { index, base } = await loadRegistryIndex(indexPath);
		const entry = findRegistryEntry(index, 'example/cardiology');
		await installRegistryPack(entry, base, indexPath, { globalPath });
		blockedPath.value = cachedPackPath(entry.ref, { globalPath });
		const e = await caughtAsync(() => installRegistryPack(entry, base, indexPath, { globalPath }));
		blockedPath.value = undefined;
		expect((e as Error).message).toMatch(/install failed and rollback was incomplete/);
		expect(ownNextStep(e)).toMatch(/lexicon doctor/);
		expect(ownNextStep(e)).toContain(cachedPackPath(entry.ref, { globalPath }));
		expectActionable(e, /lexicon doctor/);
	});

	it('a removal whose rollback cannot complete names the files and lexicon doctor', async () => {
		const { index, base } = await loadRegistryIndex(indexPath);
		const entry = findRegistryEntry(index, 'example/cardiology');
		await installRegistryPack(entry, base, indexPath, { globalPath });
		const stateFile = path.join(registryDir({ globalPath }), 'registry.json');
		blockedPath.value = stateFile;
		const e = await caughtAsync(() => uninstallRegistryPack(entry.ref, indexPath, { globalPath }));
		blockedPath.value = undefined;
		expect((e as Error).message).toMatch(/removal failed and rollback was incomplete/);
		expectActionable(e, /lexicon doctor/);
		expect(ownNextStep(e)).toContain(stateFile);
	});
});

describe('doctor --fix --apply keeps the fix in a skip note', () => {
	let tmp: string;
	let globalPath: string;
	let env: NodeJS.ProcessEnv;
	const now = () => new Date('2026-10-25T18:00:00Z');

	beforeEach(async () => {
		tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-fixgap-')));
		globalPath = path.join(tmp, 'cfg', 'lexicon.yaml');
		await fs.mkdir(path.dirname(globalPath), { recursive: true });
		await fs.writeFile(globalPath, 'version: 1\nterms: []\n');
		env = { ...process.env, HOME: tmp, LEXICON_PATH: globalPath, XDG_CONFIG_HOME: path.join(tmp, 'xdg'), LEXICON_DEBUG: '' };
	});

	afterEach(async () => {
		await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});

	it('a backup path with 100 existing backups keeps the cleanup command in the skip note', async () => {
		const trust = getTrustPath({ cwd: tmp, env, home: tmp });
		await fs.writeFile(trust, '{ not json');
		const plan = await planFixes({ cwd: tmp, env, home: tmp, now });
		expect(plan.fixes.some((f) => f.file === trust)).toBe(true);
		// Every name backup() would try already exists.
		const base = `${trust}.bak-20261025T180000Z`;
		for (let n = 0; n < 100; n++) await fs.writeFile(n === 0 ? base : `${base}-${n}`, 'x');
		const out = await applyFixes(plan, { cwd: tmp, env, home: tmp, now });
		const skipped = out.results.find((r) => !r.applied);
		expect(skipped?.message).toMatch(/no free backup name beside/);
		expect(skipped?.message).toMatch(/remove the ones you no longer need/);
		expect(skipped?.message).toMatch(/lexicon doctor --fix --apply/);
	});
});
