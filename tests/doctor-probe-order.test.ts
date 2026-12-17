import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runDoctorReport } from '../src/cli/cmd-doctor.js';
import type { CompanionRun } from '../src/cli/companions.js';

describe('lexicon doctor probe order', () => {
  it('spawns the companion handshakes before any synchronous probe blocks the event loop', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'lex-doctor-order-'));
    const events: string[] = [];
    const exec = (file: string): string => {
      events.push(`exec:${file}`);
      return 'no servers';
    };
    const companionRunner = async (command: string): Promise<CompanionRun> => {
      events.push(`companion:${command}`);
      return { kind: 'missing' };
    };
    const report = await runDoctorReport({ cwd: home }, { home, platform: 'linux', env: { PATH: '' }, exec, companionRunner });
    const firstExec = events.findIndex((e) => e.startsWith('exec:'));
    const lastCompanion = events.map((e) => e.startsWith('companion:')).lastIndexOf(true);
    expect(firstExec).toBeGreaterThan(-1);
    expect(lastCompanion).toBeGreaterThan(-1);
    expect(lastCompanion).toBeLessThan(firstExec);
    expect(report.companions?.map((c) => c.state)).toEqual(['missing', 'missing']);
  });
});
