/**
 * What a prompt containing "it's X not Y" can rely on from the UserPromptSubmit
 * hook, end to end through `runHook` over a real lexicon file: the hook asks
 * the agent to call learn_correction (and queues a pending alias) only when
 * the sentence corrects how a name is spelled. A contrast between two values,
 * two pieces of code or two ordinary words gets no line and queues nothing,
 * because an agent that follows the line makes one an alias of the other and
 * every later use of it in a prompt is rewritten.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PENDING_FILE_NAME } from '../src/core/pending.js';
import { runHook } from '../src/hooks/user-prompt-submit.js';

let dir: string;
let savedPath: string | undefined;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexicon-hook-filter-')));
  const file = path.join(dir, 'lexicon.yaml');
  await fs.writeFile(file, 'version: 1\nterms:\n  - canonical: Ashlr.AI\n    aliases: [Ashler]\n    category: brand\n');
  savedPath = process.env.LEXICON_PATH;
  process.env.LEXICON_PATH = file;
});

afterEach(async () => {
  if (savedPath === undefined) delete process.env.LEXICON_PATH;
  else process.env.LEXICON_PATH = savedPath;
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** The hook's additionalContext for `prompt` ('' when it printed nothing). */
async function contextFor(prompt: string): Promise<string> {
  const out = await runHook(JSON.stringify({ session_id: 's1', transcript_path: '/tmp/t.jsonl', cwd: dir, hook_event_name: 'UserPromptSubmit', prompt }));
  if (out === '') return '';
  const doc = JSON.parse(out) as { hookSpecificOutput?: { additionalContext?: string } };
  return doc.hookSpecificOutput?.additionalContext ?? '';
}

/** The pending queue's text, or '' when the hook queued nothing. */
async function pendingText(): Promise<string> {
  return fs.readFile(path.join(dir, PENDING_FILE_NAME), 'utf8').catch(() => '');
}

describe('hook: which "it\'s X not Y" sentences become a learn_correction request', () => {
  // Catches: "it's port 8080 not port 3000" asked the agent to record heard
  // "port 3000", meant "port 8080" (any side holding a digit counted as a
  // numeronym), and the alias learned rewrote every later "port 3000".
  it.each([
    "it's port 8080 not port 3000",
    "it's version 2 not version 3",
    "it's node 22 not node 20",
    "it's p1 not p2",
    "it's 3 retries not 5 retries",
    'step 3 should be step 2',
  ])('says nothing and queues nothing for two values that differ only in a number: %s', async (prompt) => {
    expect(await contextFor(prompt)).toBe('');
    expect(await pendingText()).toBe('');
  });

  it.each([
    ["it's k8s not kates", 'kates', 'k8s'],
    ["it's Auth0 not auth zero", 'auth zero', 'Auth0'],
    ["it's web3 not web three", 'web three', 'web3'],
    ["it's v2 not v 2", 'v 2', 'v2'],
  ])('still flags a name written with a digit and queues it for review: %s', async (prompt, heard, meant) => {
    expect(await contextFor(prompt)).toContain(`learn_correction tool with heard: ${JSON.stringify(heard)}, meant: ${JSON.stringify(meant)}.`);
    const pending = await pendingText();
    expect(pending).toContain(heard);
    expect(pending).toContain(meant);
  });

  it('flags two numbered values when the user quotes them as spellings', async () => {
    expect(await contextFor('it\'s "port 8080" not "port 3000"')).toContain('learn_correction tool with heard: "port 3000", meant: "port 8080".');
  });

  // The two sides resemble each other as closely as a misheard name does, so
  // only their shape says they are code.
  it.each([
    "it's getUser() not getUsr()",
    "it's fetchUser(id) not fetchUsers(id)",
    "it's max_retries=3 not max_retry=3",
    "it's {name} not {nmae}",
    "it's user.name = x not user.nme = x",
  ])('says nothing and queues nothing when a side is code: %s', async (prompt) => {
    expect(await contextFor(prompt)).toBe('');
    expect(await pendingText()).toBe('');
  });

  // Two everyday words that happen to open alike: "handler" must not become
  // an alias of "helper".
  it.each([
    "it's the handler not the helper",
    "it's worker not wrapper",
    "it's bundle not button",
    "I think it's feature not filter",
  ])('says nothing and queues nothing for two ordinary lowercase words: %s', async (prompt) => {
    expect(await contextFor(prompt)).toBe('');
    expect(await pendingText()).toBe('');
  });

  it('flags the same two words once the user quotes one as a spelling', async () => {
    expect(await contextFor('it\'s "worker" not wrapper')).toContain('learn_correction tool with heard: "wrapper", meant: "worker".');
    expect(await pendingText()).toContain('wrapper');
  });

  it('a correction next to dictation gets both: the lexicon rewrite and the learn_correction line', async () => {
    const ctx = await contextFor("ping Ashler about the deploy. it's Vercel not versel");
    expect(ctx).toContain('"Ashler" -> "Ashlr.AI"');
    expect(ctx).toContain('learn_correction tool with heard: "versel", meant: "Vercel".');
  });

  it('a value contrast next to dictation keeps the rewrite and adds no learn_correction line', async () => {
    const ctx = await contextFor("ping Ashler about the deploy. it's port 8080 not port 3000");
    expect(ctx).toContain('"Ashler" -> "Ashlr.AI"');
    expect(ctx).not.toContain('learn_correction');
    expect(await pendingText()).toBe('');
  });
});
