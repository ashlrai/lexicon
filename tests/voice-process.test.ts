/**
 * The real process seam of `lexicon voice` (src/voice/process.ts): spawning
 * plain `node` children, never ffmpeg or whisper-cli. Temp directories only.
 */
import { existsSync, promises as fs, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { defaultExec, defaultIsAlive, defaultKill, defaultSpawn } from '../src/voice/process.js';
import { stopRecorder } from '../src/voice/recorder.js';
import { transcribeFile } from '../src/voice/transcribe.js';

const node = process.execPath;

it('processes an empty transcript without introducing text', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-voice-empty-'));
  try {
    const result = await transcribeFile(path.join(dir, 'capture.wav'), {
      lexicon: { version: 1, terms: [{ canonical: 'Ashlr.AI', aliases: ['Ashler'] }] },
      whisperCli: node,
      modelOptions: { globalPath: path.join(dir, 'lexicon.yaml'), env: {}, fallbackDirs: [], exists: () => true },
      tmpDir: dir,
      exec: () => defaultExec(node, ['-e', 'process.stdout.write("")']),
    });
    expect(result.raw).toBe('');
    expect(result.output).toBe('');
    expect(result.normalized).toEqual({ input: '', output: '', replacements: [], changed: false });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it.each([
  ['adjacent bracket tags', 'Send[noise][music]Ashler the report [MUSIC].', 'Send Ashler the report.', 'Send Ashlr.AI the report.'],
  ['adjacent noise annotations', 'Tell *laughs*(soft music) Ashler (the lead) to continue.', 'Tell Ashler (the lead) to continue.', 'Tell Ashlr.AI (the lead) to continue.'],
  ['ordinary text', 'Please send the report (including the notes) today.', 'Please send the report (including the notes) today.', 'Please send the report (including the notes) today.'],
])('processes %s without losing surrounding words', async (_label, transcript, raw, output) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-voice-text-'));
  try {
    const result = await transcribeFile(path.join(dir, 'capture.wav'), {
      lexicon: { version: 1, terms: [{ canonical: 'Ashlr.AI', aliases: ['Ashler'] }] },
      whisperCli: node,
      modelOptions: { globalPath: path.join(dir, 'lexicon.yaml'), env: {}, fallbackDirs: [], exists: () => true },
      tmpDir: dir,
      exec: () => defaultExec(node, ['-e', `process.stdout.write(${JSON.stringify(transcript)})`]),
    });
    expect(result.raw).toBe(raw);
    expect(result.normalized.input).toBe(raw);
    expect(result.output).toBe(output);
    expect(result.normalized.output).toBe(output);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('defaultExec', () => {
  // Catches: Ctrl-C during transcription had no way to stop whisper-cli.
  it('stops the child when the signal aborts and resolves with code null', async () => {
    const ctrl = new AbortController();
    const t0 = Date.now();
    const run = defaultExec(node, ['-e', 'setTimeout(() => {}, 20000)'], { signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 50);
    const r = await run;
    expect(r.code).toBeNull();
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it('an ordinary run is untouched by a signal that never aborts', async () => {
    const r = await defaultExec(node, ['-e', 'process.stdout.write("ok")'], { signal: new AbortController().signal });
    expect(r).toMatchObject({ code: 0, stdout: 'ok' });
  });
});

describe('defaultExec timeout', () => {
  // Catches: a child killed at timeoutMs read exactly like one killed by any other signal.
  it('says timedOut when timeoutMs ran out', async () => {
    const r = await defaultExec(node, ['-e', 'setTimeout(() => {}, 20000)'], { timeoutMs: 100 });
    expect(r).toMatchObject({ code: null, timedOut: true });
    const quick = await defaultExec(node, ['-e', '0'], { timeoutMs: 10_000 });
    expect(quick.timedOut).toBeUndefined();
  });
});

describe('defaultSpawn', () => {
  it('stops an attached recorder through the PID seam and retains its stderr', async () => {
    const child = defaultSpawn(node, ['-e', 'process.stderr.write("ready\\n"); setTimeout(() => {}, 20000)'], { detached: false });
    try {
      const pid = child.pid;
      if (pid === undefined) throw new Error('child did not start');
      // Wait until Node is running, so SIGINT cannot race process startup.
      await vi.waitFor(() => expect(child.stderr()).toBe('ready\n'), { timeout: 5_000 });
      expect(defaultIsAlive(pid)).toBe(true);
      const stopped = await stopRecorder({ pid, isAlive: defaultIsAlive, kill: defaultKill, platform: process.platform });
      await child.exited;
      expect(stopped.killed).toBe(false);
      expect(defaultIsAlive(pid)).toBe(false);
      expect(child.stderr()).toBe('ready\n');
    } finally {
      if (child.pid !== undefined && defaultIsAlive(child.pid)) defaultKill(child.pid, 'SIGKILL');
      await child.exited;
    }
  });

  const hasProcFd = process.platform === 'linux' && existsSync('/proc/self/fd');
  // Catches: the parent kept the detached recorder's log descriptor open, one per start.
  it.skipIf(!hasProcFd)('closes its copy of a detached child\'s log descriptor, and the child still writes the log', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-voice-process-'));
    try {
      const logFile = path.join(dir, 'recorder.log');
      const openFds = (): number => readdirSync('/proc/self/fd').length;
      const before = openFds();
      const children = [];
      for (let i = 0; i < 3; i += 1) {
        children.push(defaultSpawn(node, ['-e', 'process.stderr.write("from the recorder\\n")'], { detached: true, logFile }));
      }
      for (const child of children) await child.exited;
      expect(openFds()).toBeLessThanOrEqual(before);
      expect(await fs.readFile(logFile, 'utf8')).toBe('from the recorder\n'.repeat(3));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

/**
 * The rest of the seam's stated contract (VoiceExec / VoiceSpawn): what a
 * missing binary, a failing binary, a stdin payload, an early Ctrl-C and a
 * runaway output look like to the voice pipeline. Real `node` children only.
 */
describe('defaultExec contract', () => {
  const missing = path.join(os.tmpdir(), `lexicon-no-such-binary-${process.pid}`);

  it('rejects with ENOENT when the binary cannot be started', async () => {
    await expect(defaultExec(missing, [])).rejects.toMatchObject({ code: 'ENOENT' });
    // Also with a timeout and a signal armed: neither turns the failure into a result.
    await expect(defaultExec(missing, [], { timeoutMs: 5_000, signal: new AbortController().signal })).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('resolves a non-zero exit with its code and both streams instead of rejecting', async () => {
    const r = await defaultExec(node, ['-e', 'process.stdout.write("partial"); process.stderr.write("model not found"); process.exit(3)']);
    expect(r).toEqual({ code: 3, stdout: 'partial', stderr: 'model not found' });
  });

  it('writes the stdin payload to the child and closes it', async () => {
    const r = await defaultExec(node, ['-e', 'let s="";process.stdin.on("data",(c)=>s+=c).on("end",()=>process.stdout.write(s.toUpperCase()))'], { stdin: 'ashler said hi' });
    expect(r).toMatchObject({ code: 0, stdout: 'ASHLER SAID HI' });
  });

  it('a child that never reads stdin still finishes cleanly', async () => {
    const r = await defaultExec(node, ['-e', 'process.stdout.write("done")'], { stdin: 'x'.repeat(256 * 1024) });
    expect(r).toMatchObject({ code: 0, stdout: 'done' });
  });

  // Catches: an interrupt that lands before whisper starts must not let it run to completion.
  it('stops the child at once when the signal had already aborted', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const t0 = Date.now();
    const r = await defaultExec(node, ['-e', 'setTimeout(() => process.stdout.write("finished"), 20000)'], { signal: ctrl.signal });
    expect(r.code).toBeNull();
    expect(r.stdout).toBe('');
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it('stops a child whose stdout passes 16 MiB and keeps at most that much', async () => {
    const limit = 16 * 1024 * 1024;
    const t0 = Date.now();
    const r = await defaultExec(node, ['-e', 'const b=Buffer.alloc(1<<20,97);(function w(){while(process.stdout.write(b));process.stdout.once("drain",w)})()']);
    expect(r.code).toBeNull();
    expect(r.stdout.length).toBeGreaterThan(0);
    expect(r.stdout.length).toBeLessThanOrEqual(limit);
    expect(Date.now() - t0).toBeLessThan(20_000);
  });
});

describe('defaultSpawn contract', () => {
  it('a missing binary resolves exited with null instead of throwing or rejecting', async () => {
    const child = defaultSpawn(path.join(os.tmpdir(), `lexicon-no-such-recorder-${process.pid}`), [], { detached: false });
    expect(child.pid).toBeUndefined();
    await expect(child.exited).resolves.toBeNull();
    expect(child.stderr()).toBe('');
  });

  it('resolves exited with the recorder\'s own exit code', async () => {
    const child = defaultSpawn(node, ['-e', 'process.stderr.write("no input device"); process.exit(1)'], { detached: false });
    await expect(child.exited).resolves.toBe(1);
    expect(child.stderr()).toBe('no input device');
  });

  it('appends a detached recorder\'s stderr to its log file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-voice-log-'));
    try {
      const logFile = path.join(dir, 'recorder.log');
      await fs.writeFile(logFile, 'earlier run\n');
      const child = defaultSpawn(node, ['-e', 'process.stderr.write("from the recorder\\n")'], { detached: true, logFile });
      await child.exited;
      expect(await fs.readFile(logFile, 'utf8')).toBe('earlier run\nfrom the recorder\n');
      // Detached output goes to the log, never into this process.
      expect(child.stderr()).toBe('');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('still starts a detached recorder when its log file cannot be opened', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-voice-nolog-'));
    try {
      const logFile = path.join(dir, 'missing-dir', 'recorder.log');
      const child = defaultSpawn(node, ['-e', 'process.stderr.write("lost"); process.exit(0)'], { detached: true, logFile });
      expect(child.pid).toEqual(expect.any(Number));
      await expect(child.exited).resolves.toBe(0);
      expect(existsSync(logFile)).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
