/**
 * `lexicon pending` as a person and a script see it: the lines accept and
 * reject print, `--dry-run`, and what each failure says and exits with (a
 * pending file that cannot be read, an accept the lexicon refuses, a call
 * with nothing selected). tests/pending.test.ts covers the queue itself.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addTerm, listPending, loadLexicon, pendingId, pendingPathFor, queueCorrections } from '../src/core/index.js';
import { runPendingAccept, runPendingList, runPendingReject } from '../src/cli/cmd-pending.js';
import { makeIO } from './helpers.js';

let dir: string;
let globalPath: string;
let o: { globalPath: string; cwd: string };

const ASHLER = pendingId('Ashler', 'Ashlr.AI');
const VERSEL = pendingId('versel', 'Vercel');

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-pending-cli-'));
  globalPath = path.join(dir, 'config', 'lexicon.yaml');
  const cwd = path.join(dir, 'work');
  await fs.mkdir(cwd, { recursive: true });
  o = { globalPath, cwd };
  await addTerm({ canonical: 'Ashlr.AI', aliases: [], category: 'brand' }, o);
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function queueBoth(): Promise<void> {
  await queueCorrections([{ heard: 'Ashler', meant: 'Ashlr.AI' }, { heard: 'versel', meant: 'Vercel' }], o);
}

async function aliasesOf(canonical: string): Promise<string[] | undefined> {
  return (await loadLexicon(o)).merged.terms.find((t) => t.canonical === canonical)?.aliases;
}

async function queuedIds(): Promise<string[]> {
  return (await listPending(o)).entries.map((e) => e.id);
}

describe('lexicon pending (list)', () => {
  it('says the queue is empty, naming the file', async () => {
    const io = makeIO();
    expect(await runPendingList(o, io)).toBe(0);
    expect(io.out).toBe(`no pending aliases (${pendingPathFor(globalPath)})\n`);
    expect(io.err).toBe('');
  });

  it('counts one entry in the singular and ends with how to accept or reject', async () => {
    await queueCorrections([{ heard: 'Ashler', meant: 'Ashlr.AI' }], o);
    const io = makeIO();
    expect(await runPendingList(o, io)).toBe(0);
    const lines = io.out.trimEnd().split('\n');
    expect(lines[0]).toBe(`1 pending alias in ${pendingPathFor(globalPath)}; none of them changes matching until accepted:`);
    expect(lines.at(-1)).toBe('accept: lexicon pending accept <id...>   reject: lexicon pending reject <id...>   (or --all)');
    expect(io.out).toMatch(new RegExp(`${ASHLER}\\s+Ashler\\s+Ashlr\\.AI\\s+1\\s+\\d{4}-\\d{2}-\\d{2}`));
  });

  it('still lists the queue when the lexicon does not parse', async () => {
    await queueBoth();
    await fs.writeFile(globalPath, 'terms: [unclosed\n');
    const io = makeIO();
    expect(await runPendingList({ ...o, json: true }, io)).toBe(0);
    const doc = JSON.parse(io.out) as { ok: boolean; pending: { id: string; alreadyKnown: boolean }[] };
    expect(doc.ok).toBe(true);
    expect(doc.pending.map((e) => [e.id, e.alreadyKnown])).toEqual([[ASHLER, false], [VERSEL, false]]);
  });
});

describe('lexicon pending accept', () => {
  it('prints what each accepted entry now corrects to and where it was written', async () => {
    await queueBoth();
    const io = makeIO();
    expect(await runPendingAccept([], { ...o, all: true }, io)).toBe(0);
    expect(io.out).toBe(`accepted ${ASHLER}: Ashler -> Ashlr.AI in ${globalPath}\naccepted ${VERSEL}: versel -> Vercel in ${globalPath}\n`);
    expect(io.err).toBe('');
    expect(await aliasesOf('Ashlr.AI')).toEqual(['Ashler']);
    expect(await aliasesOf('Vercel')).toEqual(['versel']);
    expect(await queuedIds()).toEqual([]);
  });

  it('takes an id in any case and with spaces around it, once', async () => {
    await queueBoth();
    const io = makeIO();
    expect(await runPendingAccept([` ${ASHLER.toUpperCase()} `, ASHLER], o, io)).toBe(0);
    expect(io.out).toBe(`accepted ${ASHLER}: Ashler -> Ashlr.AI in ${globalPath}\n`);
    expect(await queuedIds()).toEqual([VERSEL]);
  });

  it('--dry-run says what it would accept and writes neither the queue nor the lexicon', async () => {
    await queueBoth();
    const before = await fs.readFile(globalPath, 'utf8');
    const io = makeIO();
    expect(await runPendingAccept([ASHLER], { ...o, dryRun: true }, io)).toBe(0);
    expect(io.out).toBe(`would accept ${ASHLER}: Ashler -> Ashlr.AI in ${globalPath}\nnothing was written; run without --dry-run to accept\n`);
    const json = makeIO();
    expect(await runPendingAccept([ASHLER], { ...o, dryRun: true, json: true }, json)).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, dryRun: true, accepted: [{ id: ASHLER, heard: 'Ashler', meant: 'Ashlr.AI', canonical: 'Ashlr.AI', path: globalPath }], failed: [], unknown: [] });
    expect(await fs.readFile(globalPath, 'utf8')).toBe(before);
    expect(await queuedIds()).toEqual([ASHLER, VERSEL]);
  });

  it('accepts the ids it knows and exits 1 for the one it does not', async () => {
    await queueBoth();
    const io = makeIO();
    expect(await runPendingAccept([ASHLER, 'deadbeef'], o, io)).toBe(1);
    expect(io.out).toBe(`accepted ${ASHLER}: Ashler -> Ashlr.AI in ${globalPath}\n`);
    expect(io.err).toBe('lexicon: no pending alias with id deadbeef; run lexicon pending list to see the ids\n');
    expect(await queuedIds()).toEqual([VERSEL]);
  });

  describe('when the lexicon refuses the write', () => {
    beforeEach(async () => {
      await queueBoth();
      await fs.writeFile(globalPath, 'terms: [unclosed\n');
    });

    it('exits 1, names each entry on stderr and leaves it pending', async () => {
      const io = makeIO();
      expect(await runPendingAccept([ASHLER], o, io)).toBe(1);
      expect(io.out).toBe('');
      expect(io.err).toMatch(new RegExp(`^lexicon: ${ASHLER} not accepted: .*lexicon\\.yaml.* \\(it stays pending\\)\\n$`, 's'));
      expect(await queuedIds()).toEqual([ASHLER, VERSEL]);
    });

    it('--json leads with ok: false, the error and what to do, and lists the entry under failed', async () => {
      const io = makeIO();
      expect(await runPendingAccept([ASHLER], { ...o, json: true }, io)).toBe(1);
      const doc = JSON.parse(io.out) as { ok: boolean; error: string; nextStep: string; accepted: unknown[]; failed: { id: string; error: string }[]; unknown: string[] };
      expect(doc).toMatchObject({ ok: false, nextStep: 'the entries not accepted stay pending; fix what error names and accept them again', accepted: [], unknown: [] });
      expect(doc.failed).toEqual([{ id: ASHLER, error: expect.stringContaining('lexicon.yaml') }]);
      expect(doc.error).toBe(`${ASHLER} not accepted: ${doc.failed[0].error}`);
      expect(io.err).toContain(`lexicon: ${ASHLER} not accepted: `);
    });
  });
});

describe('lexicon pending reject', () => {
  it('prints each rejected entry and learns nothing', async () => {
    await queueBoth();
    const io = makeIO();
    expect(await runPendingReject([], { ...o, all: true }, io)).toBe(0);
    expect(io.out).toBe(`rejected ${ASHLER}: Ashler -> Ashlr.AI (not learned)\nrejected ${VERSEL}: versel -> Vercel (not learned)\n`);
    expect(await aliasesOf('Ashlr.AI')).toEqual([]);
    expect(await aliasesOf('Vercel')).toBeUndefined();
    expect(await queuedIds()).toEqual([]);
  });

  it('--dry-run says what it would reject and keeps the queue', async () => {
    await queueBoth();
    const io = makeIO();
    expect(await runPendingReject([VERSEL], { ...o, dryRun: true }, io)).toBe(0);
    expect(io.out).toBe(`would reject ${VERSEL}: versel -> Vercel (not learned)\nnothing was written; run without --dry-run to reject\n`);
    const json = makeIO();
    expect(await runPendingReject([VERSEL], { ...o, dryRun: true, json: true }, json)).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, dryRun: true, rejected: [VERSEL], unknown: [] });
    expect(await queuedIds()).toEqual([ASHLER, VERSEL]);
    // Not remembered as rejected either: the same correction can still be queued.
    expect((await queueCorrections([{ heard: 'versel', meant: 'Vercel' }], o)).queued).toHaveLength(1);
  });
});

describe('failures every pending command shares', () => {
  it('--json answers a call with nothing selected with ok: false and how to list the ids', async () => {
    for (const [verb, run] of [['accept', runPendingAccept], ['reject', runPendingReject]] as const) {
      const io = makeIO();
      expect(await run([], { ...o, json: true }, io)).toBe(1);
      const error = `nothing to ${verb}: no ids were given`;
      const nextStep = 'run lexicon pending list, then pass the ids you want to select, or use --all to select the entire queue';
      expect(JSON.parse(io.out)).toEqual({ ok: false, error, nextStep });
      expect(io.err).toBe(`lexicon: ${error}\nlexicon: ${nextStep}\n`);
    }
  });

  it('a pending file that is not a queue is named, with what to do, and never overwritten', async () => {
    const file = pendingPathFor(globalPath);
    await fs.writeFile(file, 'pending: {not: [a list\n');
    // The step names the file and the command that moves it aside; the error says where the YAML breaks.
    const nextStep =
      `fix ${file} in an editor, or move it aside to start a fresh queue (mv ${file} ${file}.bad): ` +
      'it holds only suggestions waiting for review, so no term is lost. Check with: lexicon pending list';
    const runs = [
      (extra: { json?: boolean }, io: ReturnType<typeof makeIO>) => runPendingList({ ...o, ...extra }, io),
      (extra: { json?: boolean }, io: ReturnType<typeof makeIO>) => runPendingAccept([], { ...o, all: true, ...extra }, io),
      (extra: { json?: boolean }, io: ReturnType<typeof makeIO>) => runPendingReject([], { ...o, all: true, ...extra }, io),
    ];
    for (const run of runs) {
      const text = makeIO();
      expect(await run({}, text)).toBe(1);
      expect(text.out).toBe('');
      expect(text.err).toMatch(/^lexicon: .*pending-aliases\.yaml is not valid YAML: line 1: /);
      expect(text.err.endsWith(`lexicon: ${nextStep}\n`)).toBe(true);

      const json = makeIO();
      expect(await run({ json: true }, json)).toBe(1);
      expect(JSON.parse(json.out)).toEqual({ ok: false, error: expect.stringContaining(file), nextStep });
    }
    expect(await fs.readFile(file, 'utf8')).toBe('pending: {not: [a list\n');
  });
});
