import { promises as fs } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contractLine } from './helpers/contract.js';
import { fakeTranscribe as transcribe, type FakeWhisper } from './helpers/fake-whisper.js';

// Contract: docs/CONTRACT.md, src/voice/transcribe.ts. transcribeFile feeds
// whisper's JSON (or its stdout) through cleanTranscript, which drops `[...]`
// tags, `*...*` of one to three plain words and noise `(...)`, then collapses
// whitespace and trims, and through normalize(). A transcript of ordinary
// speech carries nothing to drop, so `raw` must come back verbatim and
// normalize() must report changed: false with no replacements. The
// cleanTranscript half is covered next to the source and in
// tests/clean-transcript-ordinary-text.test.ts; this file exercises the whole
// stage, which the other transcribeFile tests reach only with a tag to remove
// or an empty result.
const bullet = contractLine('`transcribeFile(wav, opts: TranscribeOptions');

describe('transcribeFile plain transcript', () => {
  it('still documents cleaning then normalizing in docs/CONTRACT.md', () => {
    expect(bullet).toContain('`transcribeFile(wav, opts: TranscribeOptions');
    expect(bullet).toContain('cleans, normalizes');
  });

  it.each<[string, FakeWhisper, string]>([
    ['one JSON segment', { segments: ['Please send the report to the team.'] }, 'Please send the report to the team.'],
    ['several JSON segments', { segments: ['Please send the report', 'to the team,', 'then go home.'] }, 'Please send the report to the team, then go home.'],
    ['a question with non-ASCII names', { segments: ['Did Zoë already ship the café menu?'] }, 'Did Zoë already ship the café menu?'],
    ['contractions and a possessive', { segments: ["Let's ping Mason's team about Friday's deploy."] }, "Let's ping Mason's team about Friday's deploy."],
    ['numbers and punctuation', { segments: ['Version 2.5 shipped at 3:45 pm, up 3%, for $1,250.75.'] }, 'Version 2.5 shipped at 3:45 pm, up 3%, for $1,250.75.'],
    ['the stdout fallback', { stdout: 'Ship it tonight!' }, 'Ship it tonight!'],
    ['stdout with a trailing newline', { stdout: 'First we ship. Then we rest.\n' }, 'First we ship. Then we rest.'],
  ])('returns raw and output verbatim when ordinary speech comes from %s', async (_label, whisper, expected) => {
    const { result } = await transcribe(whisper);
    expect(result.raw).toBe(expected);
    expect(result.output).toBe(expected);
    expect(result.normalized).toMatchObject({ input: expected, output: expected, changed: false, replacements: [] });
  });

  it.each([
    ['a four-word starred span', 'Please keep *these four spoken words* intact.'],
    ['spaced math asterisks', 'The total is 2 * 3 * 4, not 24.'],
    ['starred words holding a digit', 'Please keep *room 2* ready.'],
    ['a spoken parenthetical', 'Please review (the new build) today.'],
    ['a parenthetical holding a digit', 'Call +1 (555) 010-2030, or meet at 5 (not 6) pm.'],
    ['an unmatched opening asterisk', 'Please keep *the draft'],
    ['an unmatched opening bracket', 'Please keep [unfinished speech.'],
    ['an unmatched closing bracket', 'Please keep unfinished] speech.'],
  ])('preserves %s, which is not an annotation, through the whole stage', async (_label, sentence) => {
    const { result } = await transcribe({ segments: [sentence] });
    expect(result.raw).toBe(sentence);
    expect(result.output).toBe(sentence);
    expect(result.normalized.changed).toBe(false);
  });

  it('preserves an unmatched opening bracket across Whisper segments while correcting a later alias', async () => {
    const { result } = await transcribe({ segments: ['Please [ask', 'Ashler to send the report.'] });
    expect(result.raw).toBe('Please [ask Ashler to send the report.');
    expect(result.output).toBe('Please [ask Ashlr.AI to send the report.');
  });

  it('keeps the speech after an unmatched opening bracket in Whisper stdout', async () => {
    const { result } = await transcribe({ stdout: '[MUSIC] Please keep [the draft.\nSend the final report tomorrow.' });
    const expected = 'Please keep [the draft. Send the final report tomorrow.';
    expect(result.raw).toBe(expected);
    expect(result.output).toBe(expected);
  });

  it('preserves speech around an unmatched opening asterisk in Whisper stdout without throwing', async () => {
    const expected = 'Please keep the *draft and send the final report tomorrow.';
    await expect(transcribe({ stdout: 'Please keep the *draft [MUSIC]\nand send the final report tomorrow.' }))
      .resolves.toMatchObject({ result: { raw: expected, output: expected } });
  });

  it('changes only whitespace when whisper pads ordinary speech', async () => {
    const { result } = await transcribe({ segments: ['  Please   review\nthe \tcafé   menu.  '] });
    expect(result.raw).toBe('Please review the café menu.');
    expect(result.raw.replace(/\s/g, '')).toBe('Pleasereviewthecafémenu.');
  });

  it('still runs whisper-cli once on the WAV and resolves the model', async () => {
    const { result, execCalls, wav } = await transcribe({ segments: ['Ship it.'] });
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0].cmd).toBe('/fake/whisper-cli');
    expect(execCalls[0].args).toEqual(expect.arrayContaining(['-f', wav]));
    expect(result.model.name).toBe('base.en');
  });

  it('removes the private scratch directory after a plain transcript too', async () => {
    const { tmpDir } = await transcribe({ segments: ['Ship it.'] });
    const left = (await fs.readdir(tmpDir)).filter((name) => name.startsWith('lexicon-whisper-'));
    expect(left).toEqual([]);
  });

  it('still applies the lexicon when a dictated word is an alias', async () => {
    const { result } = await transcribe({ segments: [' ping ashler '] });
    expect(result.raw).toBe('ping ashler');
    expect(result.output).toBe('ping Ashlr.AI');
    expect(result.normalized.changed).toBe(true);
  });
});
