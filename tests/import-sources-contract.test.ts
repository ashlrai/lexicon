/**
 * What `lexicon import --guided` proposes from a real-looking calendar,
 * address book and GitHub account, and what the evidence line under each
 * candidate reads. Every source runs on injected deps; nothing here touches
 * the machine.
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { getImportSource, harvestImportSources, mergeCandidates } from '../src/core/import-sources.js';
import type { HarvestCandidate, ImportSourceDeps } from '../src/core/index.js';

const HOME = '/fake/home';
const CAL_DIR = path.join(HOME, 'Library', 'Calendars');
const BOOK_DIR = path.join(HOME, 'Library', 'Application Support', 'AddressBook');

function deps(overrides: ImportSourceDeps = {}): Required<ImportSourceDeps> {
  return {
    platform: 'darwin',
    home: HOME,
    exists: () => false,
    readText: () => {
      throw new Error('unexpected read');
    },
    readDir: () => [],
    isDirectory: () => false,
    fileSize: () => undefined,
    exec: () => {
      throw new Error('unexpected exec');
    },
    ...overrides,
  };
}

/** A calendar holding `files` (name -> text) directly under ~/Library/Calendars. */
function calendar(files: Record<string, string>, sizes: Record<string, number> = {}): Required<ImportSourceDeps> {
  return deps({
    exists: (p) => p === CAL_DIR,
    readDir: (p) => (p === CAL_DIR ? Object.keys(files) : []),
    fileSize: (p) => sizes[path.basename(p)] ?? files[path.basename(p)]?.length,
    readText: (p) => {
      const text = files[path.basename(p)];
      if (text === undefined) throw new Error(`unexpected read ${p}`);
      return text;
    },
  });
}

const event = (...lines: string[]): string => ['BEGIN:VEVENT', ...lines, 'END:VEVENT', ''].join('\r\n');
const byName = (found: readonly HarvestCandidate[]): Map<string, HarvestCandidate> => new Map(found.map((c) => [c.canonical, c]));

describe('calendar event titles', () => {
  const source = getImportSource('calendar');

  // Calendar writes `Lunch\, Kestrel Labs`: the backslash is the file's
  // escape, not part of the title the user typed.
  it('shows a title as the user typed it, not with the .ics escapes', async () => {
    const found = byName(
      await source.harvest(calendar({ 'a.ics': event('SUMMARY:Lunch\\, Kestrel Labs\\; then demo\\nRoom 4', 'ATTENDEE;CN=Ada Byron:mailto:ada@example.com') })),
    );
    expect(found.get('Ada Byron')?.evidence).toEqual(['calendar: Lunch, Kestrel Labs; then demo Room 4']);
    expect(found.get('Kestrel Labs')?.evidence).toEqual(['calendar event title: Lunch, Kestrel Labs; then demo Room 4']);
  });

  it('ends a name at a comma, colon or bracket instead of gluing two phrases into one', async () => {
    const found = byName(
      await source.harvest(
        calendar({
          'a.ics': event('SUMMARY:Lunch, Kestrel Labs') + event('SUMMARY:Review: Kestrel Labs (Quillborne Annex)') + event('SUMMARY:St. Louis Harbor'),
        }),
      ),
    );
    expect(found.get('Kestrel Labs')?.count).toBe(2);
    expect(found.has('Quillborne Annex')).toBe(true);
    // A period is part of an abbreviation, not the end of the phrase.
    expect(found.has('St Louis Harbor')).toBe(true);
    expect([...found.keys()].filter((name) => /Lunch|Review/.test(name))).toEqual([]);
  });

  it('reads the title after SUMMARY parameters, even a quoted one holding a colon', async () => {
    const found = byName(
      await source.harvest(
        calendar({
          'a.ics':
            event('SUMMARY;LANGUAGE=en-US:Zephyrine planning', 'ATTENDEE;CN=Ada Byron:mailto:ada@example.com') +
            event('SUMMARY;ALTREP="https://example.com/notes":Zephyrine retro', 'ORGANIZER;CN=Ada Byron:mailto:ada@example.com'),
        }),
      ),
    );
    expect(found.get('Zephyrine')?.count).toBe(2);
    expect(found.get('Ada Byron')?.evidence).toEqual(['calendar: Zephyrine planning', 'calendar: Zephyrine retro']);
  });

  it('proposes a multi-word title name seen once, and an attendee seen once, but not a lone word seen once', async () => {
    const found = byName(
      await source.harvest(calendar({ 'a.ics': event('SUMMARY:Kestrel Labs onboarding with Zephyrine', 'ATTENDEE;CN=Ada Byron:mailto:ada@example.com') })),
    );
    expect([...found.keys()].sort()).toEqual(['Ada Byron', 'Kestrel Labs']);
    expect(found.get('Kestrel Labs')).toMatchObject({ category: 'other', source: 'import:calendar', count: 1 });
  });

  it('names the role when the event has no title', async () => {
    const found = byName(
      await source.harvest(calendar({ 'a.ics': event('ATTENDEE;CN=Ada Byron:mailto:ada@example.com', 'ORGANIZER;CN=Grace Hopper:mailto:grace@example.com') })),
    );
    expect(found.get('Ada Byron')?.evidence).toEqual(['calendar attendee']);
    expect(found.get('Grace Hopper')?.evidence).toEqual(['calendar organizer']);
  });

  it('skips a calendar file over the size cap or one that cannot be read, and keeps the rest', async () => {
    const d = calendar(
      {
        'big.ics': event('ATTENDEE;CN=Too Big:mailto:big@example.com'),
        'gone.ics': event('ATTENDEE;CN=Never Read:mailto:gone@example.com'),
        'ok.ics': event('ATTENDEE;CN=Ada Byron:mailto:ada@example.com'),
        'notes.txt': event('ATTENDEE;CN=Not Calendar:mailto:n@example.com'),
      },
      { 'big.ics': 512 * 1024 + 1 },
    );
    const readText = d.readText;
    d.readText = (p) => {
      if (p.endsWith('gone.ics')) throw new Error('EACCES');
      return readText(p);
    };
    expect((await source.harvest(d)).map((c) => c.canonical)).toEqual(['Ada Byron']);
  });

  it('does not look inside hidden directories', async () => {
    const hidden = path.join(CAL_DIR, '.Trash');
    const d = deps({
      exists: (p) => p === CAL_DIR,
      readDir: (p) => (p === CAL_DIR ? ['.Trash'] : p === hidden ? ['old.ics'] : []),
      isDirectory: (p) => p === hidden,
      fileSize: () => 10,
      readText: () => event('ATTENDEE;CN=Deleted Person:mailto:d@example.com'),
    });
    expect(await source.harvest(d)).toEqual([]);
  });
});

describe('contacts', () => {
  const source = getImportSource('contacts');
  const book = (dbPath: string, rows: string | Error, extra: ImportSourceDeps = {}): Required<ImportSourceDeps> =>
    deps({
      exists: (p) => p === dbPath,
      exec: (file, args) => {
        if (file !== 'sqlite3') throw new Error(`unexpected exec ${file}`);
        if (args[0] === '--version') return '3.46.1';
        if (rows instanceof Error) throw rows;
        return rows;
      },
      ...extra,
    });

  it('finds the address book of a synced account when there is no local one', async () => {
    const account = path.join(BOOK_DIR, 'Sources', 'ABCD-1234');
    const d = book(path.join(account, 'AddressBook-v22.abcddb'), 'Ada\tByron\t\n', {
      readDir: (p) => (p === path.join(BOOK_DIR, 'Sources') ? ['ABCD-1234', '.DS_Store'] : []),
      isDirectory: (p) => p === account,
    });
    expect(await source.checkAvailable(d)).toEqual({ available: true });
    expect((await source.harvest(d)).map((c) => c.canonical)).toEqual(['Ada Byron']);
  });

  it('counts a person who has two cards once per card, and keeps a company-only card as a brand', async () => {
    const d = book(path.join(BOOK_DIR, 'AddressBook-v22.abcddb'), 'Ada\tByron\tKestrel Labs\nAda\tByron\t\n\t\tQuillborne\n');
    const found = byName(await source.harvest(d));
    expect(found.get('Ada Byron')).toMatchObject({ category: 'person', count: 2, evidence: ['macOS Contacts'] });
    expect(found.get('Kestrel Labs')).toMatchObject({ category: 'brand', evidence: ['macOS Contacts organization'] });
    expect(found.get('Quillborne')).toMatchObject({ category: 'brand', count: 1 });
    expect(found.size).toBe(3);
  });

  it('leaves out a one-letter name, a two-letter company and anything over 80 characters', async () => {
    const long = 'N'.repeat(81);
    const d = book(path.join(BOOK_DIR, 'AddressBook-v22.abcddb'), `J\t\tHP\n${long}\t\t${long}\nBo\t\tIBM\n`);
    expect((await source.harvest(d)).map((c) => c.canonical).sort()).toEqual(['Bo', 'IBM']);
  });

  it('proposes nothing, without throwing, when the database cannot be queried', async () => {
    const d = book(path.join(BOOK_DIR, 'AddressBook-v22.abcddb'), new Error('database is locked'));
    await expect(source.harvest(d)).resolves.toEqual([]);
  });
});

describe('github', () => {
  const source = getImportSource('github');
  const gh = (api: Record<string, unknown>): Required<ImportSourceDeps> =>
    deps({
      platform: 'linux',
      exec: (file, args) => {
        if (file !== 'gh') throw new Error(`unexpected exec ${file}`);
        if (args[0] === 'auth') return 'Logged in';
        const body = api[args[1] as string];
        if (body === undefined) throw new Error('HTTP 404');
        return typeof body === 'string' ? body : JSON.stringify(body);
      },
    });

  it('keeps a login as one word and proposes no multi-word alias for it', async () => {
    const found = byName(await source.harvest(gh({ user: { login: 'kestrel-quill', name: null } })));
    const login = found.get('kestrel-quill');
    expect(login).toMatchObject({ category: 'identifier', source: 'import:github', evidence: ['GitHub username'] });
    expect(login?.suggestedAliases.filter((a) => /\s/.test(a))).toEqual([]);
  });

  it('leaves out a login GitHub could not have issued and a bot profile name', async () => {
    const found = await source.harvest(
      gh({
        user: { login: 'not a login', name: 'Release Bot' },
        'user/orgs': [{ login: 'kestrel' }],
        'orgs/kestrel/members': [{ login: 'under_score' }, { login: '-leading' }, { login: 'quillborne' }, { login: 42 }],
      }),
    );
    expect(found.map((c) => c.canonical)).toEqual(['quillborne']);
  });

  it('names the owner in the evidence of a repo and merges a repo listed under both the org and the user', async () => {
    const found = byName(
      await source.harvest(
        gh({
          user: { login: 'adabyron' },
          'user/orgs': [{ login: 'kestrel' }],
          'orgs/kestrel/repos': [{ name: 'zephyrcast' }],
          'user/repos': [{ name: 'zephyrcast', owner: { login: 'kestrel' } }, { name: 'dotfiles' }, { name: '  ' }],
        }),
      ),
    );
    expect(found.get('zephyrcast')).toMatchObject({ category: 'product', count: 2, evidence: ['GitHub repo kestrel/zephyrcast'] });
    expect(found.get('dotfiles')?.evidence).toEqual(['GitHub repo dotfiles']);
    expect([...found.keys()].sort()).toEqual(['adabyron', 'dotfiles', 'zephyrcast']);
  });

  it('keeps what the other calls returned when one answers with something that is not JSON', async () => {
    const found = await source.harvest(gh({ user: { login: 'adabyron' }, 'user/orgs': '<html>rate limited</html>', 'user/repos': [{ name: 'zephyrcast' }] }));
    expect(found.map((c) => c.canonical).sort()).toEqual(['adabyron', 'zephyrcast']);
  });
});

describe('harvestImportSources', () => {
  const both = (): Required<ImportSourceDeps> => {
    const cal = calendar({ 'a.ics': event('SUMMARY:Sync', 'ATTENDEE;CN=Ada Byron:mailto:ada@example.com', 'ATTENDEE;CN=Grace Hopper:mailto:g@example.com') });
    const db = path.join(BOOK_DIR, 'AddressBook-v22.abcddb');
    return {
      ...cal,
      exists: (p) => p === CAL_DIR || p === db,
      exec: (file, args) => {
        if (file === 'sqlite3') return args[0] === '--version' ? '3.46.1' : 'ada\tbyron\t\nAda\tByron\t\nAda\tByron\t\n';
        throw new Error(`unexpected exec ${file}`);
      },
    };
  };

  it('adds up one person across sources, the most-seen spelling first with every evidence line', async () => {
    const found = await harvestImportSources(['calendar', 'contacts'], both());
    expect(found.map((c) => [c.canonical, c.count])).toEqual([
      ['Ada Byron', 4],
      ['Grace Hopper', 1],
    ]);
    expect(found[0].evidence).toEqual(['calendar: Sync', 'macOS Contacts']);
  });

  it('returns at most `limit` candidates, the most-seen first, and none for a limit of 0 or less', async () => {
    expect((await harvestImportSources(['calendar', 'contacts'], both(), { limit: 1 })).map((c) => c.canonical)).toEqual(['Ada Byron']);
    expect(await harvestImportSources(['calendar', 'contacts'], both(), { limit: 0 })).toEqual([]);
    expect(await harvestImportSources(['calendar', 'contacts'], both(), { limit: -5 })).toEqual([]);
  });

  it('skips a source this machine does not have instead of failing the others', async () => {
    const found = await harvestImportSources(['contacts', 'calendar', 'email', 'slack'], { ...both(), platform: 'linux' });
    expect(found).toEqual([]);
  });
});

describe('mergeCandidates', () => {
  const cand = (canonical: string, count: number, extra: Partial<HarvestCandidate> = {}): HarvestCandidate => ({
    canonical,
    category: 'person',
    source: 'import:contacts',
    evidence: [`seen ${canonical}`],
    count,
    suggestedAliases: [],
    ...extra,
  });

  it('leaves the candidates it was given untouched', () => {
    const first = cand('Mccann', 1, { suggestedAliases: ['mc cann'] });
    const second = cand('McCann', 3, { suggestedAliases: ['mac cann'], evidence: ['seen McCann', 'seen Mccann'] });
    const before = JSON.stringify([first, second]);
    mergeCandidates([first, second]);
    expect(JSON.stringify([first, second])).toBe(before);
  });

  it('takes the category and source of the spelling that won, lists each evidence line once and unions the aliases', () => {
    const [merged, ...rest] = mergeCandidates([
      cand('Mccann', 1, { suggestedAliases: ['mc cann'] }),
      cand('McCann', 3, { category: 'brand', source: 'import:github', suggestedAliases: ['MC CANN', 'mac cann', 'mccann'], evidence: ['seen McCann', 'seen Mccann'] }),
    ]);
    expect(rest).toEqual([]);
    expect(merged).toMatchObject({ canonical: 'McCann', category: 'brand', source: 'import:github', count: 4 });
    expect(merged.evidence).toEqual(['seen Mccann', 'seen McCann']);
    expect(merged.suggestedAliases).toEqual(['mc cann', 'Mccann', 'mac cann']);
  });

  // Each address book card arrives with a count of 1, so the winner has to
  // be the spelling with the most cards, not the first card read.
  it('lets the spelling seen most often win, wherever it comes in the list', () => {
    const [merged] = mergeCandidates([cand('ada byron', 1), cand('Ada Byron', 1), cand('Ada Byron', 1)]);
    expect(merged).toMatchObject({ canonical: 'Ada Byron', count: 3 });
    expect(merged.suggestedAliases).toEqual(['ada byron']);
  });

  it('keeps the first spelling on a tie', () => {
    expect(mergeCandidates([cand('Mccann', 2), cand('McCann', 2)])[0]).toMatchObject({ canonical: 'Mccann', count: 4, suggestedAliases: [] });
  });
});
