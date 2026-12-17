import { promises as fsp } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IMPORT_FORMATS,
  IMPORT_FORMAT_INFO,
  decodeImportBytes,
  detectImportEncoding,
  detectImportFormat,
  importLexicon,
  isImportFormat,
} from '../src/core/importers/index.js';
import { parseCsv } from '../src/core/importers/csv-parse.js';
import { exportLexicon } from '../src/core/exporters/index.js';
import type { Lexicon, Term } from '../src/core/types.js';
import { cpuMs } from './helpers.js';

// ---------------------------------------------------------------------------
// Fixtures (inline: realistic exports from each app)
// ---------------------------------------------------------------------------

const WISPR_CSV =
  '﻿word,replacement\r\n' +
  'Ashler,Ashlr.AI\r\n' +
  'Ashlar,Ashlr.AI\r\n' +
  '"Ashley, our AI",Ashlr.AI\r\n' +
  'Mason Wyeth,Mason Wyatt\r\n' +
  '"Open ""Claw""",OpenClaw\r\n' +
  'kubectl,\r\n' +
  ',Nothing\r\n' +
  'ashlr.ai,Ashlr.AI\r\n' +
  '\r\n';

const MACOS_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<array>
	<dict>
		<key>phrase</key>
		<string>A&amp;B &lt;Corp&gt;</string>
		<key>shortcut</key>
		<string>a and b&apos;s</string>
	</dict>
	<dict>
		<key>phrase</key>
		<string>Ashlr.AI</string>
		<key>shortcut</key>
		<string>Ashler</string>
	</dict>
	<dict>
		<key>phrase</key>
		<string>Ashlr.AI</string>
		<key>shortcut</key>
		<string>Ashlar</string>
	</dict>
	<dict>
		<key>phrase</key>
		<string>caf&#233; &#x2603;</string>
		<key>shortcut</key>
		<string>cafe snowman</string>
	</dict>
	<dict>
		<key>phrase</key>
		<string></string>
		<key>shortcut</key>
		<string>orphan</string>
	</dict>
	<dict>
		<key>something</key>
		<integer>1</integer>
	</dict>
</array>
</plist>
`;

const SUPERWHISPER_JSON = JSON.stringify(
  [
    { original: 'Ashler', replacement: 'Ashlr.AI' },
    { original: 'ashlar', replacement: 'ashlr.ai' },
    { original: 'Mason Wyeth', replacement: 'Mason Wyatt' },
    { original: 'x', replacement: '' },
    'not an object',
  ],
  null,
  2,
);

const ESPANSO_YAML = `# espanso match file
matches:
  - trigger: ":ashler"
    replace: Ashlr.AI
    word: true
  - trigger: Ashlar
    replace: Ashlr.AI
    propagate_case: false
  - triggers: [":mw", "Mason Wyeth"]
    replace: Mason Wyatt
  - trigger: ":date"
    replace: "{{today}}"
    vars:
      - name: today
        type: date
  - trigger: ":sig"
    replace: |
      Mason
      Ashlr.AI
  - regex: "hey(?P<n>.*)"
    replace: "hi $n"
`;

const TEXT_FILE = `# names STT gets wrong
Ashlr.AI: Ashler, Ashlar
Mason Wyatt = Mason Wyeth | Mason White
kubectl
Ashlr.AI: ashler, Ashley our AI
Ashlr:AI = ashlr colon ai
: no canonical

OpenClaw: OpenClaw
`;

const OUR_CSV =
  'canonical,alias,category,phonetic\n' +
  'Ashlr.AI,Ashler,brand,ASH-ler\n' +
  'Ashlr.AI,Ashlar,brand,ASH-ler\n' +
  'Mason Wyatt,Mason Wyeth,person,\n' +
  'kubectl,cube control,NotACategory,\n' +
  ',orphan,brand,\n';

const OUR_JSON = JSON.stringify({
  version: 1,
  terms: [
    { canonical: 'Ashlr.AI', aliases: ['Ashler'], category: 'brand', scope: 'project', hits: 7, createdAt: '2024-01-01T00:00:00Z' },
    { canonical: 'Mason Wyatt', aliases: ['Mason Wyeth'], category: 'person', source: 'user' },
  ],
});

function byCanonical(terms: readonly Term[]): Record<string, Term> {
  return Object.fromEntries(terms.map((t) => [t.canonical, t]));
}

// ---------------------------------------------------------------------------
// csv-parse
// ---------------------------------------------------------------------------

describe('parseCsv', () => {
  it('handles quotes, escaped quotes, embedded newlines, CRLF and BOM', () => {
    const rows = parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n"multi\nline",z\n\nlast,');
    expect(rows.map((r) => r.fields)).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"'],
      ['multi\nline', 'z'],
      ['last', ''],
    ]);
    expect(rows.map((r) => r.line)).toEqual([1, 2, 3, 6]);
  });

  it('returns nothing for empty input', () => {
    expect(parseCsv('')).toEqual([]);
    expect(parseCsv('\n\r\n')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Per-format importers
// ---------------------------------------------------------------------------

describe('importLexicon', () => {
  it('lists every format with info', () => {
    expect(IMPORT_FORMATS).toContain('auto');
    for (const f of IMPORT_FORMATS) {
      expect(IMPORT_FORMAT_INFO[f].description).toBeTruthy();
      expect(isImportFormat(f)).toBe(true);
    }
    expect(isImportFormat('nope')).toBe(false);
    expect(() => importLexicon('x', 'nope' as never)).toThrow(/Unknown import format/);
  });

  it('wispr: merges rows by canonical, tolerates BOM/CRLF/quotes, keeps words without replacement', () => {
    const result = importLexicon(WISPR_CSV, 'wispr');
    expect(result.format).toBe('wispr');
    const terms = byCanonical(result.terms);
    expect(Object.keys(terms).sort()).toEqual(['Ashlr.AI', 'Mason Wyatt', 'Nothing', 'OpenClaw', 'kubectl']);
    expect(terms['Ashlr.AI'].aliases).toEqual(['Ashler', 'Ashlar', 'Ashley, our AI']);
    expect(terms['OpenClaw'].aliases).toEqual(['Open "Claw"']);
    expect(terms['kubectl'].aliases).toEqual([]);
    expect(terms['Nothing'].aliases).toEqual([]);
    expect(result.terms.every((t) => t.source === 'import')).toBe(true);
    expect(result.skipped).toEqual([]);
  });

  it('wispr: works without a header', () => {
    const result = importLexicon('Ashler,Ashlr.AI\nAshlar,Ashlr.AI\n', 'wispr');
    expect(result.terms).toHaveLength(1);
    expect(result.terms[0].aliases).toEqual(['Ashler', 'Ashlar']);
  });

  it('macos: shortcut is the alias, phrase the canonical, entities decoded', () => {
    const result = importLexicon(MACOS_PLIST, 'macos');
    const terms = byCanonical(result.terms);
    expect(Object.keys(terms).sort()).toEqual(['A&B <Corp>', 'Ashlr.AI', 'café ☃']);
    expect(terms['A&B <Corp>'].aliases).toEqual(["a and b's"]);
    expect(terms['Ashlr.AI'].aliases).toEqual(['Ashler', 'Ashlar']);
    expect(terms['café ☃'].aliases).toEqual(['cafe snowman']);
    expect(result.skipped).toHaveLength(2);
    expect(result.skipped[0]).toEqual({ line: 29, reason: 'empty canonical' });
    expect(result.skipped[1].reason).toMatch(/no phrase\/shortcut/);
  });

  it('macos: rejects non-plist input', () => {
    expect(() => importLexicon('word,replacement\n', 'macos')).toThrow(/plist/);
  });

  it('macos: tolerates whitespace and newlines between tags, and non-string values', () => {
    const plist = [
      '<plist version="1.0"><array>',
      '<dict >',
      '  <key >phrase</key >',
      '',
      '  <string >Ashlr.AI</string >',
      '  <key>shortcut</key>',
      '  <string>Ashler</string>',
      '  <key>weight</key><integer>3</integer>',
      '  <key>flag</key><true/>',
      '</dict >',
      '<dict><key>phrase</key><string/><key>shortcut</key><string>x</string></dict>',
      '<dict><key>phrase</key><string>Open</string><key>shortcut</key>',
      '</array></plist>',
    ].join('\n');
    const result = importLexicon(plist, 'macos');
    expect(byCanonical(result.terms)['Ashlr.AI'].aliases).toEqual(['Ashler']);
    expect(result.terms).toHaveLength(1);
    expect(result.skipped).toEqual([{ line: 11, reason: 'empty canonical' }]);
  });

  it('macos: a 2 MB adversarial plist (unclosed <dict>/<key> tags) parses in linear time', () => {
    const chunk = '<dict>'.repeat(64) + '<key>'.repeat(64);
    const adversarial = `<plist><array>${chunk.repeat(Math.ceil((2 * 1024 * 1024) / chunk.length))}`;
    expect(adversarial.length).toBeGreaterThanOrEqual(2 * 1024 * 1024);
    let result!: ReturnType<typeof importLexicon>;
    expect(cpuMs(() => { result = importLexicon(adversarial, 'macos'); })).toBeLessThan(500);
    expect(result.terms).toEqual([]);

    // Closed dicts full of unclosed keys, and the reverse, are just as cheap.
    const closedDicts = `<plist><array>${`<dict>${'<key>'.repeat(200)}</dict>`.repeat(2000)}`;
    let closed!: ReturnType<typeof importLexicon>;
    expect(cpuMs(() => { closed = importLexicon(closedDicts, 'macos'); })).toBeLessThan(500);
    expect(closed.skipped).toHaveLength(2000);
  });

  it('superwhisper: reads the array form and the { replacements } form', () => {
    const result = importLexicon(SUPERWHISPER_JSON, 'superwhisper');
    const terms = byCanonical(result.terms);
    expect(Object.keys(terms).sort()).toEqual(['Ashlr.AI', 'Mason Wyatt']);
    // case-insensitive canonical merge keeps the first spelling and dedupes aliases
    expect(terms['Ashlr.AI'].aliases).toEqual(['Ashler', 'ashlar']);
    expect(result.skipped).toEqual([
      { line: 4, reason: 'empty canonical' },
      { line: 5, reason: 'entry is not an object' },
    ]);

    const wrapped = importLexicon(JSON.stringify({ replacements: [{ original: 'a', replacement: 'B' }] }), 'superwhisper');
    expect(wrapped.terms).toEqual([{ canonical: 'B', aliases: ['a'], source: 'import' }]);
    expect(() => importLexicon('{"nope": 1}', 'superwhisper')).toThrow(/expected a JSON array/);
    expect(() => importLexicon('not json', 'superwhisper')).toThrow(/invalid JSON/);
  });

  it('espanso: trigger -> alias, replace -> canonical; skips vars, multiline and regex matches', () => {
    const result = importLexicon(ESPANSO_YAML, 'espanso');
    const terms = byCanonical(result.terms);
    expect(Object.keys(terms).sort()).toEqual(['Ashlr.AI', 'Mason Wyatt']);
    expect(terms['Ashlr.AI'].aliases).toEqual(['ashler', 'Ashlar']);
    expect(terms['Mason Wyatt'].aliases).toEqual(['mw', 'Mason Wyeth']);
    expect(result.skipped.map((s) => s.reason)).toEqual([
      expect.stringMatching(/vars/),
      expect.stringMatching(/multi-line/),
      expect.stringMatching(/no trigger/),
    ]);
    expect(result.skipped.map((s) => s.line)).toEqual([11, 16, 20]);
    expect(() => importLexicon('foo: bar\n', 'espanso')).toThrow(/matches/);
    expect(() => importLexicon('matches: [\n', 'espanso')).toThrow(/invalid YAML/);
  });

  it('text: all three line shapes, comments, merging, and an alias equal to the canonical dropped', () => {
    const result = importLexicon(TEXT_FILE, 'text');
    const terms = byCanonical(result.terms);
    expect(Object.keys(terms).sort()).toEqual(['Ashlr.AI', 'Ashlr:AI', 'Mason Wyatt', 'OpenClaw', 'kubectl']);
    expect(terms['Ashlr.AI'].aliases).toEqual(['Ashler', 'Ashlar', 'Ashley our AI']);
    expect(terms['Mason Wyatt'].aliases).toEqual(['Mason Wyeth', 'Mason White']);
    expect(terms['Ashlr:AI'].aliases).toEqual(['ashlr colon ai']);
    expect(terms['kubectl'].aliases).toEqual([]);
    expect(terms['OpenClaw'].aliases).toEqual([]);
    expect(result.skipped).toEqual([{ line: 7, reason: 'empty canonical' }]);
  });

  it('csv: our own header, category validated, unknown category dropped', () => {
    const result = importLexicon(OUR_CSV, 'csv');
    const terms = byCanonical(result.terms);
    expect(Object.keys(terms).sort()).toEqual(['Ashlr.AI', 'Mason Wyatt', 'kubectl']);
    expect(terms['Ashlr.AI']).toMatchObject({ aliases: ['Ashler', 'Ashlar'], category: 'brand', phonetic: 'ASH-ler' });
    expect(terms['Mason Wyatt']).toMatchObject({ aliases: ['Mason Wyeth'], category: 'person' });
    expect(terms['Mason Wyatt'].phonetic).toBeUndefined();
    expect(terms['kubectl'].category).toBeUndefined();
    expect(result.skipped).toEqual([{ line: 6, reason: 'empty canonical' }]);
  });

  it('csv: columns can be reordered via the header', () => {
    const result = importLexicon('alias,category,canonical\nAshler,brand,Ashlr.AI\n', 'csv');
    expect(result.terms[0]).toMatchObject({ canonical: 'Ashlr.AI', aliases: ['Ashler'], category: 'brand' });
  });

  it('json: parses our own lexicon and drops scope/hits/createdAt', () => {
    const result = importLexicon(OUR_JSON, 'json');
    expect(result.terms).toEqual([
      { canonical: 'Ashlr.AI', aliases: ['Ashler'], category: 'brand', source: 'import' },
      { canonical: 'Mason Wyatt', aliases: ['Mason Wyeth'], category: 'person', source: 'user' },
    ]);
    expect(() => importLexicon('{"terms": [{"canonical": ""}]}', 'json')).toThrow(/Invalid lexicon/);
  });

  it('applies opts.source to every term', () => {
    const result = importLexicon(OUR_JSON, 'json', { source: 'learned' });
    expect(result.terms.every((t) => t.source === 'learned')).toBe(true);
  });

  // -------------------------------------------------------------------------
  // auto-detect
  // -------------------------------------------------------------------------

  it('auto: detects every format from content', () => {
    expect(detectImportFormat(MACOS_PLIST)).toBe('macos');
    expect(detectImportFormat(SUPERWHISPER_JSON)).toBe('superwhisper');
    expect(detectImportFormat('{"replacements": []}')).toBe('superwhisper');
    expect(detectImportFormat(OUR_JSON)).toBe('json');
    expect(detectImportFormat('version: 1\nterms:\n  - canonical: X\n')).toBe('json');
    expect(detectImportFormat(ESPANSO_YAML)).toBe('espanso');
    expect(detectImportFormat(WISPR_CSV)).toBe('wispr');
    expect(detectImportFormat(OUR_CSV)).toBe('csv');
    expect(detectImportFormat(TEXT_FILE)).toBe('text');
  });

  it('auto: uses the filename extension to break ties for header-less files', () => {
    expect(detectImportFormat('Ashler,Ashlr.AI\n', 'wispr-dictionary.csv')).toBe('wispr');
    expect(detectImportFormat('Ashler,Ashlr.AI\n')).toBe('text');
    expect(detectImportFormat('<array></array>', 'stuff.plist')).toBe('macos');
  });

  it('auto: importLexicon reports the resolved format', () => {
    for (const [content, format] of [
      [WISPR_CSV, 'wispr'],
      [MACOS_PLIST, 'macos'],
      [SUPERWHISPER_JSON, 'superwhisper'],
      [ESPANSO_YAML, 'espanso'],
      [TEXT_FILE, 'text'],
      [OUR_CSV, 'csv'],
      [OUR_JSON, 'json'],
    ] as const) {
      const result = importLexicon(content, 'auto');
      expect(result.format).toBe(format);
      expect(result.terms.length).toBeGreaterThan(0);
    }
  });

  it('auto: unknown JSON shape asks for --format', () => {
    expect(() => importLexicon('{"foo": 1}', 'auto')).toThrow(/could not detect/);
  });

  // -------------------------------------------------------------------------
  // round trips
  // -------------------------------------------------------------------------

  const lexicon: Lexicon = {
    version: 1,
    terms: [
      { canonical: 'Ashlr.AI', aliases: ['Ashler', 'Ashley, our AI'], category: 'brand' },
      { canonical: 'OpenClaw', aliases: ['open claw', 'Open "Claw"'], category: 'product' },
      { canonical: 'A&B <Corp>', aliases: ["a and b's"], category: 'brand' },
      { canonical: 'kubectl', aliases: [] },
      { canonical: 'Ashlr:AI', aliases: ['ashlr colon ai'] },
    ],
  };
  const expectedPairs = lexicon.terms.map((t) => [t.canonical, t.aliases] as const).sort((a, b) => a[0].localeCompare(b[0]));
  const pairsOf = (terms: readonly Term[]): (readonly [string, string[]])[] =>
    terms.map((t) => [t.canonical, t.aliases] as const).sort((a, b) => a[0].localeCompare(b[0]));

  it('round-trips text export -> import', () => {
    const text = exportLexicon(lexicon, 'text');
    const result = importLexicon(text, 'auto');
    expect(result.format).toBe('text');
    expect(pairsOf(result.terms)).toEqual(expectedPairs);
    expect(result.skipped).toEqual([]);
  });

  it('round-trips macos export -> import (terms with aliases)', () => {
    const plist = exportLexicon(lexicon, 'macos');
    const result = importLexicon(plist, 'auto');
    expect(result.format).toBe('macos');
    // the plist has one entry per alias, so alias-less terms cannot survive
    expect(pairsOf(result.terms)).toEqual(expectedPairs.filter(([, aliases]) => aliases.length > 0));
  });

  it('round-trips wispr, superwhisper, espanso, csv and json exports', () => {
    for (const format of ['wispr', 'superwhisper', 'espanso', 'csv'] as const) {
      const result = importLexicon(exportLexicon(lexicon, format), 'auto');
      expect(result.format, format).toBe(format);
      expect(pairsOf(result.terms), format).toEqual(expectedPairs.filter(([, aliases]) => aliases.length > 0));
    }
    const json = importLexicon(exportLexicon(lexicon, 'json'), 'auto');
    expect(json.format).toBe('json');
    expect(pairsOf(json.terms)).toEqual(expectedPairs);
  });
});

// ---------------------------------------------------------------------------
// Encoding
//
// A fresh-user walkthrough found that `lexicon import` read every file as
// UTF-8. Two encodings a Windows user produces by accident are not UTF-8, and
// each failed differently and wrongly: UTF-16LE (PowerShell `Out-File`,
// Notepad's "Unicode") reached the schema as NUL-riddled mojibake and was
// rejected with an error naming the *destination* lexicon, and Latin-1
// imported with exit 0 and permanently recorded "Caf�" as the canonical
// spelling of "Café". Each test below names the one it holds shut.
// ---------------------------------------------------------------------------

const TERMS_TEXT = 'Ashlr.AI: ashler, ashlar\nCafé: cafe\nKubernetes: kubernetties\n';

function utf16le(text: string, bom = true): Buffer {
  const body = Buffer.from(text, 'utf16le');
  return bom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body;
}

function utf16be(text: string, bom = true): Buffer {
  const body = Buffer.from(text, 'utf16le').swap16();
  return bom ? Buffer.concat([Buffer.from([0xfe, 0xff]), body]) : body;
}

const UTF16_CASES = [
  { encoding: 'utf-16le', encode: utf16le, bom: true },
  { encoding: 'utf-16le', encode: utf16le, bom: false },
  { encoding: 'utf-16be', encode: utf16be, bom: true },
  { encoding: 'utf-16be', encode: utf16be, bom: false },
];

describe('import encoding', () => {
  it.each(UTF16_CASES)('refuses a partial final $encoding code unit, BOM=$bom, before importing a shorter spelling', ({ encoding, encode, bom }) => {
    for (const [text, format] of [['Ashlr.AI', 'text'], ['canonical,alias\nAshlr.AI,ashler', 'csv']] as const) {
      const complete = encode(text, bom);
      const truncated = complete.subarray(0, complete.length - 1);
      expect(detectImportEncoding(truncated)).toBe(encoding);
      expect(() => importLexicon(decodeImportBytes(truncated, { path: 'synthetic-dictionary.txt' }).text, format))
        .toThrow('synthetic-dictionary.txt is incomplete UTF-16 text');
      expect(() => decodeImportBytes(truncated, { label: 'standard input' })).toThrow(/standard input is incomplete UTF-16/);
    }
  });

  it.each(UTF16_CASES)('keeps complete $encoding accents, surrogate pairs and offset views exact, BOM=$bom', ({ encoding, encode, bom }) => {
    const text = 'Ashlr.AI: ashler\r\nCafé: cafe\r\nOrbit 🚀: orbit\r\n';
    const bytes = encode(text, bom);
    const padded = Buffer.concat([Buffer.from([0xff, 0x00, 0xff]), bytes, Buffer.from([0x00])]);
    const view = new Uint8Array(padded.buffer, padded.byteOffset + 3, bytes.length);
    const decoded = decodeImportBytes(view);
    expect(decoded).toEqual({ text, encoding });
    expect(importLexicon(decoded.text, 'text').terms.map((term) => term.canonical)).toEqual(['Ashlr.AI', 'Café', 'Orbit 🚀']);
    const csv = 'canonical,alias\nAshlr.AI,ashler';
    expect(importLexicon(decodeImportBytes(encode(csv, bom)).text, 'csv').terms)
      .toEqual([{ canonical: 'Ashlr.AI', aliases: ['ashler'], source: 'import' }]);
    const oddView = new Uint8Array(padded.buffer, padded.byteOffset + 3, bytes.length - 1);
    expect(() => decodeImportBytes(oddView)).toThrow(/the input is incomplete UTF-16/);
  });

  it.each([
    { name: 'UTF-8 ASCII', bytes: Buffer.from('Cat', 'utf8'), text: 'Cat' },
    { name: 'UTF-8 accent', bytes: Buffer.from('éA', 'utf8'), text: 'éA' },
    { name: 'Latin-1 ASCII', bytes: Buffer.from('Cat', 'latin1'), text: 'Cat' },
  ])('keeps valid odd-length $name input outside the UTF-16 guard', ({ bytes, text }) => {
    expect(bytes.length % 2).toBe(1);
    expect(decodeImportBytes(bytes)).toEqual({ text, encoding: 'utf-8' });
  });

  it('keeps odd-length high-byte Latin-1 under the existing unsupported-encoding policy', () => {
    const bytes = Buffer.from('AéB', 'latin1');
    expect(bytes.length % 2).toBe(1); expect(detectImportEncoding(bytes)).toBe('not-utf-8');
    expect(() => decodeImportBytes(bytes)).toThrow(/not UTF-8 text/);
    expect(() => decodeImportBytes(bytes)).not.toThrow(/incomplete UTF-16/);
  });

  it('decodes a UTF-16LE file with a BOM, the shape PowerShell Out-File writes', () => {
    // Regression: these bytes used to be read as UTF-8, so every second byte
    // became a NUL and the import died on `terms[0].canonical: must not
    // contain control characters` against the lexicon the user never touched.
    const decoded = decodeImportBytes(utf16le(TERMS_TEXT), { path: '/tmp/dict.txt' });
    expect(decoded.encoding).toBe('utf-16le');
    expect(decoded.text).toBe(TERMS_TEXT);
    expect(decoded.text).not.toContain(' ');
    const { terms } = importLexicon(decoded.text, 'auto', { filename: 'dict.txt' });
    expect(terms.map((t) => t.canonical)).toEqual(['Ashlr.AI', 'Café', 'Kubernetes']);
  });

  it('decodes UTF-16 big-endian, and either endianness without a BOM', () => {
    expect(decodeImportBytes(utf16be(TERMS_TEXT)).text).toBe(TERMS_TEXT);
    // A concatenated or re-saved export loses its BOM; the NUL in every other
    // byte still says what it is, and guessing wrong here is not silent.
    expect(decodeImportBytes(utf16le(TERMS_TEXT, false)).text).toBe(TERMS_TEXT);
    expect(decodeImportBytes(utf16be(TERMS_TEXT, false)).text).toBe(TERMS_TEXT);
    expect(detectImportEncoding(utf16le(TERMS_TEXT, false))).toBe('utf-16le');
    expect(detectImportEncoding(utf16be(TERMS_TEXT, false))).toBe('utf-16be');
  });

  it('refuses a Latin-1 file by name instead of storing a replacement character', () => {
    // Regression: this imported with exit 0 and no warning, and the lexicon
    // then asserted forever that "Café" is spelled "Caf�".
    const bytes = Buffer.from('Caf\xe9: cafe, caff\n', 'latin1');
    expect(detectImportEncoding(bytes)).toBe('not-utf-8');
    let message = '';
    try {
      decodeImportBytes(bytes, { path: '/tmp/wispr-export.txt' });
      throw new Error('expected a refusal');
    } catch (err) {
      message = (err as Error).message;
    }
    // The file the user chose, not the file they never touched.
    expect(message).toContain('/tmp/wispr-export.txt');
    expect(message).not.toContain('lexicon.yaml');
    expect(message).toContain('not UTF-8');
    // And how to get out of it.
    expect(message).toContain('iconv -f WINDOWS-1252 -t UTF-8');
    expect(message).toContain('Out-File -Encoding utf8 -NoNewline -NoClobber -LiteralPath /tmp/wispr-export.txt.utf8.txt');
  });

  it('names standard input when the bytes came from a pipe', () => {
    expect(() => decodeImportBytes(Buffer.from('Caf\xe9\n', 'latin1'), { label: 'standard input' })).toThrow(
      /standard input is not UTF-8/,
    );
  });

  it('leaves UTF-8 alone, with or without a BOM and with CRLF line endings', () => {
    // The two encodings that already worked. The gate must not cost them.
    const crlf = 'Café: cafe\r\nAshlr.AI: ashler\r\n';
    const plain = decodeImportBytes(Buffer.from(crlf, 'utf8'));
    expect(plain.encoding).toBe('utf-8');
    expect(plain.text).toBe(crlf);
    const bom = decodeImportBytes(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(crlf, 'utf8')]));
    expect(bom.encoding).toBe('utf-8');
    // Byte-identical to what readFile(path, 'utf8') returned before: the
    // parsers strip the BOM themselves and nothing here second-guesses them.
    expect(bom.text).toBe(`﻿${crlf}`);
    expect(importLexicon(bom.text, 'auto').terms.map((t) => t.canonical)).toEqual(['Café', 'Ashlr.AI']);
  });

  it('accepts a UTF-8 file that genuinely contains U+FFFD', () => {
    // The round-trip check must not confuse "the author typed this character"
    // with "we destroyed a byte getting here".
    const text = 'Glyph �: glyph\n';
    expect(decodeImportBytes(Buffer.from(text, 'utf8')).text).toBe(text);
  });

  it('refuses UTF-32 and anything carrying NUL bytes', () => {
    const utf32le = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x00]), Buffer.from('A\0\0\0', 'latin1')]);
    expect(detectImportEncoding(utf32le)).toBe('utf-32le');
    expect(() => decodeImportBytes(utf32le, { path: '/tmp/x.txt' })).toThrow(/UTF-32/);
    // A NUL is valid UTF-8 but never valid in a dictionary; letting it
    // through only moved the error onto the destination file.
    const binary = Buffer.from([0x41, 0x42, 0x43, 0x44, 0x45, 0x00, 0x46, 0x47]);
    expect(detectImportEncoding(binary)).toBe('not-text');
    expect(() => decodeImportBytes(binary, { path: '/tmp/x.bin' })).toThrow(/NUL bytes/);
  });

  it('importLexicon refuses a term carrying U+FFFD even when handed a string', () => {
    // The backstop for callers that never see bytes: the MCP
    // `import_dictionary` tool's `content` argument, and any embedder with
    // its own reader. Without it those paths could still store mojibake.
    expect(() => importLexicon('Caf�: cafe\n', 'text', { filename: 'dict.txt' })).toThrow(
      /the imported file dict\.txt was not UTF-8/,
    );
    expect(() => importLexicon('Ashlr.AI: ashl�r\n', 'text')).toThrow(/replacement character/);
    // A clean string is untouched.
    expect(importLexicon('Café: cafe\n', 'text').terms[0].canonical).toBe('Café');
  });
});

// ---------------------------------------------------------------------------
// CLI: runImport (store mocked)
// ---------------------------------------------------------------------------

const store = vi.hoisted(() => ({
  existing: new Set<string>(),
  addTerm: vi.fn(),
}));

vi.mock('../src/core/store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/store.js')>();
  return {
    ...actual,
    addTerm: store.addTerm,
    resolvePaths: vi.fn(() => ({ global: '/tmp/lexicon-import-test/global.yaml' })),
    readLexiconFile: vi.fn(async (p: string, scope: 'global' | 'project') => ({
      path: p,
      scope,
      exists: true,
      lexicon: { version: 1, terms: [...store.existing].map((c) => ({ canonical: c, aliases: [] })) },
    })),
  };
});

import { MAX_IMPORT_BYTES, importOptionConflict, runImport } from '../src/cli/cmd-import.js';
import { registerImportCommands } from '../src/cli/program.js';
import { Command } from 'commander';
import { readLexiconFile, resolvePaths } from '../src/core/store.js';
import { makeIO } from './helpers.js';


describe('runImport', () => {
  beforeEach(() => {
    store.existing = new Set(['Mason Wyatt']);
    store.addTerm.mockImplementation(async (term: Term, opts?: { scope?: string }) => ({
      file: { path: opts?.scope === 'project' ? '/tmp/proj/.lexicon.yaml' : '/tmp/lexicon-import-test/global.yaml', scope: opts?.scope ?? 'global', lexicon: { version: 1, terms: [] }, exists: true },
      term,
      created: !store.existing.has(term.canonical),
    }));
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  const read = (content: string) => async (): Promise<string> => content;

  it('imports a wispr CSV, prints a table and the summary line', async () => {
    const io = makeIO();
    const code = await runImport('wispr-dictionary.csv', {}, io, read(WISPR_CSV));
    expect(code).toBe(0);
    expect(store.addTerm).toHaveBeenCalledTimes(5);
    expect(store.addTerm.mock.calls[0][0]).toMatchObject({ canonical: 'Ashlr.AI', aliases: ['Ashler', 'Ashlar', 'Ashley, our AI'], source: 'import' });
    expect(store.addTerm.mock.calls[0][1]).toMatchObject({ scope: 'global' });
    expect(io.out).toContain('canonical');
    expect(io.out).toMatch(/Ashlr\.AI\s+Ashler, Ashlar, Ashley, our AI\s+new/);
    expect(io.out).toMatch(/Mason Wyatt\s+Mason Wyeth\s+merged/);
    expect(io.out).toContain('imported 5 terms (4 new, 1 merged, 0 skipped)');
    expect(io.out).toContain('[wispr]');
    expect(io.err).toBe('');
  });

  it('--dry-run does not write, still reports new vs merged', async () => {
    const io = makeIO();
    const code = await runImport('names.txt', { dryRun: true, format: 'text' }, io, read(TEXT_FILE));
    expect(code).toBe(0);
    expect(store.addTerm).not.toHaveBeenCalled();
    expect(io.out).toContain('dry run (text): would have imported 5 terms (4 new, 1 merged, 1 skipped)');
    expect(io.out).toMatch(/Mason Wyatt\s+Mason Wyeth, Mason White\s+merged/);
    expect(io.err).toBe('lexicon: skipped line 7: empty canonical\n');
  });

  it('--project, --category and --source are forwarded to addTerm', async () => {
    const io = makeIO();
    await runImport('-', { project: true, category: 'brand', source: 'learned' }, io, read('Ashlr.AI: Ashler\n'));
    expect(store.addTerm).toHaveBeenCalledWith(
      { canonical: 'Ashlr.AI', aliases: ['Ashler'], source: 'learned', category: 'brand' },
      expect.objectContaining({ scope: 'project' }),
    );
    expect(io.out).toContain('into project lexicon /tmp/proj/.lexicon.yaml');
  });

  it('--category does not override a category from the file', async () => {
    const io = makeIO();
    await runImport('x.csv', { category: 'person' }, io, read(OUR_CSV));
    const categories = store.addTerm.mock.calls.map((c) => {
      const term = c[0] as Term;
      return [term.canonical, term.category];
    });
    expect(categories).toEqual([
      ['Ashlr.AI', 'brand'],
      ['Mason Wyatt', 'person'],
      ['kubectl', 'person'],
    ]);
  });

  it('--json prints a report', async () => {
    const io = makeIO();
    await runImport('x.json', { json: true }, io, read(SUPERWHISPER_JSON));
    const report = JSON.parse(io.out) as { format: string; counts: Record<string, number>; terms: unknown[]; skipped: unknown[] };
    expect(report.format).toBe('superwhisper');
    expect(report.counts).toEqual({ total: 2, created: 1, merged: 1, skipped: 2 });
    expect(report.terms).toHaveLength(2);
    expect(report.skipped).toHaveLength(2);
  });

  it('unknown format lists the formats and exits 1', async () => {
    const io = makeIO();
    const code = await runImport('x', { format: 'bogus' }, io, read(''));
    expect(code).toBe(1);
    expect(io.err).toContain('unknown import format "bogus"');
    expect(io.err).toContain('superwhisper');
    expect(store.addTerm).not.toHaveBeenCalled();
  });

  // Catches: under --json an unknown format printed only the stderr lines,
  // so a script parsing stdout got nothing.
  it('unknown format under --json prints { ok: false, error, nextStep } on stdout', async () => {
    const io = makeIO();
    const code = await runImport('x', { format: 'bogus', json: true }, io, read(''));
    expect(code).toBe(1);
    expect(JSON.parse(io.out)).toEqual({
      ok: false,
      error: 'unknown import format "bogus"',
      nextStep: expect.stringContaining('superwhisper'),
    });
    expect(io.err).toContain('unknown import format "bogus"');
  });

  it('rejects an unknown --category or --source', async () => {
    await expect(runImport('x', { category: 'nope' }, makeIO(), read('A\n'))).rejects.toThrow(/unknown category/);
    await expect(runImport('x', { source: 'nope' }, makeIO(), read('A\n'))).rejects.toThrow(/unknown source/);
  });

  it('refuses input over MAX_IMPORT_BYTES before parsing it', async () => {
    const io = makeIO();
    const huge = 'Ashlr.AI: Ashler\n'.repeat(Math.ceil((MAX_IMPORT_BYTES + 1) / 'Ashlr.AI: Ashler\n'.length));
    await expect(runImport('big.txt', { format: 'text' }, io, read(huge))).rejects.toThrow(
      `big.txt is ${Buffer.byteLength(huge)} bytes, over the ${MAX_IMPORT_BYTES} byte (8 MB) import limit`,
    );
    expect(store.addTerm).not.toHaveBeenCalled();
    expect(MAX_IMPORT_BYTES).toBe(8 * 1024 * 1024);
  });

  // Catches: every other runImport test hands it pre-decoded text, so the
  // real read path (stat, readFile, decodeImportBytes under the file's own
  // name) was only covered end to end. A Latin-1 file was what once imported
  // with exit 0 and wrote "Caf<U+FFFD>" into the lexicon as a canonical.
  it('reads a real file: UTF-16LE decodes, Latin-1 is refused by its own name before anything writes', async () => {
    const dir = await fsp.mkdtemp(nodePath.join(os.tmpdir(), 'lexicon-import-enc-'));
    try {
      const utf16 = nodePath.join(dir, 'powershell.txt');
      await fsp.writeFile(utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Café: cafe\nHetzner: head sner\n', 'utf16le')]));
      const io = makeIO();
      expect(await runImport(utf16, { format: 'text', cwd: dir }, io)).toBe(0);
      expect(store.addTerm.mock.calls.map((c) => (c[0] as Term).canonical)).toEqual(['Café', 'Hetzner']);

      const latin1 = nodePath.join(dir, 'notepad.txt');
      await fsp.writeFile(latin1, Buffer.from('Caf\xe9: cafe, caff\n', 'latin1'));
      store.addTerm.mockClear();
      const err = await runImport(latin1, { format: 'text', cwd: dir }, makeIO()).then(
        () => new Error('imported'),
        (e: unknown) => e as Error,
      );
      expect(err.message).toContain(latin1);
      expect(err.message).toContain('not UTF-8');
      expect(err.message).not.toContain('lexicon.yaml');
      expect(store.addTerm).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('empty input imports nothing and exits 0', async () => {
    const io = makeIO();
    const code = await runImport('x.txt', { format: 'text' }, io, read('# only a comment\n'));
    expect(code).toBe(0);
    expect(io.out).toContain('nothing to import (text)');
    expect(store.addTerm).not.toHaveBeenCalled();
  });

  /**
   * These go through the real file reader, not an injected one, because the
   * encoding is decided there: an injected reader hands over a string that
   * has already been decoded, so it cannot reproduce either finding.
   */
  describe('real files, real encodings', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await fsp.mkdtemp(nodePath.join(os.tmpdir(), 'lexicon-encoding-'));
    });

    const write = async (name: string, bytes: Buffer): Promise<string> => {
      const p = nodePath.join(dir, name);
      await fsp.writeFile(p, bytes);
      return p;
    };

    it.each(UTF16_CASES)('default reader refuses truncated $encoding before any destination read/write, BOM=$bom', async ({ encode, bom }) => {
      const complete = encode('canonical,alias\nAshlr.AI,ashler', bom);
      const file = await write('truncated.csv', complete.subarray(0, complete.length - 1));
      try {
        for (const dryRun of [false, true]) {
          const io = makeIO();
          await expect(runImport(file, { format: 'csv', json: true, dryRun }, io))
            .rejects.toThrow(`${file} is incomplete UTF-16 text`);
          expect(io.out).toBe(''); expect(io.err).toBe('');
          expect(resolvePaths).not.toHaveBeenCalled(); expect(readLexiconFile).not.toHaveBeenCalled();
          expect(store.addTerm).not.toHaveBeenCalled();
        }
      } finally { await fsp.rm(dir, { recursive: true, force: true }); }
    });

    it('imports a UTF-16LE file with its accents intact', async () => {
      // Regression: `terms[0].canonical: must not contain control characters
      // or newlines`, pointing at the lexicon instead of this file.
      const file = await write('powershell.txt', utf16le(TERMS_TEXT));
      const io = makeIO();
      const code = await runImport(file, { format: 'text' }, io);
      expect(code).toBe(0);
      expect(store.addTerm.mock.calls.map((c) => (c[0] as Term).canonical)).toEqual(['Ashlr.AI', 'Café', 'Kubernetes']);
      expect(io.err).toBe('');
    });

    it('refuses a Latin-1 file, names it, and writes nothing', async () => {
      // Regression: exit 0, no warning, and "Caf�" written to the
      // lexicon as a canonical spelling.
      const file = await write('latin1.txt', Buffer.from('Caf\xe9: cafe, caff\n', 'latin1'));
      await expect(runImport(file, { format: 'text' }, makeIO())).rejects.toThrow(/is not UTF-8 text/);
      await expect(runImport(file, { format: 'text' }, makeIO())).rejects.toThrow(file);
      expect(store.addTerm).not.toHaveBeenCalled();
    });

    it('still imports a UTF-8 file with a BOM and CRLF endings', async () => {
      const file = await write(
        'utf8-bom.txt',
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Café: cafe\r\nAshlr.AI: ashler\r\n', 'utf8')]),
      );
      const io = makeIO();
      expect(await runImport(file, { format: 'text' }, io)).toBe(0);
      expect(store.addTerm.mock.calls.map((c) => (c[0] as Term).canonical)).toEqual(['Café', 'Ashlr.AI']);
    });
  });
});

// ---------------------------------------------------------------------------
// markdown (claude-md table + markdown bullets), issue #5
// ---------------------------------------------------------------------------

describe('markdown importer', () => {
  const CLAUDE_MD = [
    '# Project notes',
    '',
    '- **Build**: npm run build',
    '',
    '| Command | What |',
    '| --- | --- |',
    '| canonical | not a lexicon table |',
    '',
    '## Voice lexicon',
    '',
    'The user dictates with speech-to-text.',
    '',
    '| Canonical | Sounds like / STT writes | Note |',
    '| --- | --- | --- |',
    '| Ashlr.AI | Ashler, Ashley AI | brand (ASH-ler) |',
    '| Mason Wyatt | Mason White | person |',
    '| A\\|B Labs | a b labs | brand spelled with a pipe |',
    '| lonely |',
    '|  | orphan alias | |',
    '',
    'If a word looks like a garbled proper noun and is not listed, ask rather than guess.',
    '',
    '## Conventions',
    '',
    '- **Style**: tabs',
    '',
  ].join('\n');

  it('reads only the Voice lexicon section of a CLAUDE.md', () => {
    const result = importLexicon(CLAUDE_MD, 'auto', { filename: 'CLAUDE.md' });
    expect(result.format).toBe('markdown');
    expect(result.terms).toEqual([
      { canonical: 'Ashlr.AI', aliases: ['Ashler', 'Ashley AI'], source: 'import', category: 'brand', phonetic: 'ASH-ler' },
      { canonical: 'Mason Wyatt', aliases: ['Mason White'], source: 'import', category: 'person' },
      { canonical: 'A|B Labs', aliases: ['a b labs'], source: 'import', category: 'brand', notes: 'spelled with a pipe' },
    ]);
    expect(result.skipped).toEqual([
      { line: 18, reason: 'table row needs a canonical and an aliases cell' },
      { line: 19, reason: 'empty canonical' },
    ]);
  });

  it('reads markdown bullets, with and without category and aliases', () => {
    const md = '- **Ashlr.AI** (brand): Ashler, Ashlar\n- **Kubernetes**\n* **Supabase** (product)\n- **Hetzner** (hosting, EU): head sner\n';
    const result = importLexicon(md, 'auto');
    expect(result.format).toBe('markdown');
    expect(result.terms.map((t) => [t.canonical, t.aliases, t.category])).toEqual([
      ['Ashlr.AI', ['Ashler', 'Ashlar'], 'brand'],
      ['Kubernetes', [], undefined],
      ['Supabase', [], 'product'],
      ['Hetzner', ['head sner'], undefined],
    ]);
    // An unknown parenthetical is kept as a note, not dropped.
    expect(result.terms[3]?.notes).toBe('hosting, EU');
    expect(result.skipped).toEqual([]);
  });

  it('does not steal plain text or CSV from their importers', () => {
    expect(detectImportFormat('Ashlr.AI: Ashler, Ashlar\n')).toBe('text');
    expect(detectImportFormat('canonical,alias\nAshlr.AI,Ashler\n')).toBe('csv');
    expect(detectImportFormat('notes\n', 'notes.md')).toBe('markdown');
  });

  const LEX: Lexicon = {
    version: 1,
    terms: [
      { canonical: 'Ashlr.AI', aliases: ['Ashler', 'Ashley AI'], category: 'brand', phonetic: 'ASH-ler' },
      { canonical: 'Mason Wyatt', aliases: ['Mason White'], category: 'person' },
      { canonical: 'Kubernetes', aliases: ['cooper nettie'] },
    ],
  };

  it.each(['claude-md', 'markdown'] as const)('round-trips lexicon export %s', (format) => {
    const exported = exportLexicon(LEX, format);
    const result = importLexicon(exported, 'markdown');
    const byName = (ts: readonly Term[]) =>
      Object.fromEntries(ts.map((t) => [t.canonical, { aliases: t.aliases, category: t.category }]));
    expect(byName(result.terms)).toEqual(byName(LEX.terms));
    expect(result.skipped).toEqual([]);
    if (format === 'claude-md') expect(result.terms.find((t) => t.canonical === 'Ashlr.AI')?.phonetic).toBe('ASH-ler');
  });

  it.each(['claude-md', 'markdown'] as const)('keeps an alias with a comma whole through export %s', (format) => {
    const lex: Lexicon = {
      version: 1,
      terms: [
        { canonical: 'Ashlar Inc', aliases: ['Ashlar, Inc', 'Ashler', '"quoted", too'], category: 'brand' },
        { canonical: 'OpenClaw', aliases: ['Open "Claw"'], category: 'product' },
      ],
    };
    const exported = exportLexicon(lex, format);
    // The comma alias stays quoted in the output (claude-md has no importer of its own).
    expect(exported).toContain('"Ashlar, Inc", Ashler, """quoted"", too"');
    const result = importLexicon(exported, 'markdown');
    expect(result.terms.map((t) => t.aliases)).toEqual([['Ashlar, Inc', 'Ashler', '"quoted", too'], ['Open "Claw"']]);
    expect(result.skipped).toEqual([]);
  });

  it('is listed as an import format', () => {
    expect(isImportFormat('markdown')).toBe(true);
    expect(IMPORT_FORMATS).toContain('markdown');
    expect(IMPORT_FORMAT_INFO.markdown.description).toMatch(/Voice lexicon/);
  });
});

describe('auto-detection of malformed JSON', () => {
  it('refuses a Superwhisper export with a trailing comma instead of importing each line as a term', () => {
    const broken = '[\n  {"original": "ashler", "replacement": "Ashlr.AI"},\n]\n';
    expect(() => importLexicon(broken, 'auto', { filename: 'replacements.json' })).toThrow(/starts like JSON but does not parse/);
    expect(() => importLexicon('{"version": 1, "terms": [', 'auto')).toThrow(/starts like JSON but does not parse/);
  });

  it('still reads a YAML flow-style lexicon and an explicit text format', () => {
    expect(detectImportFormat('{version: 1, terms: [{canonical: Ashlr.AI, aliases: [Ashler]}]}')).toBe('json');
    expect(importLexicon('[draft] Ashlr.AI: Ashler', 'text').terms).toHaveLength(1);
    expect(detectImportFormat('[draft] Ashlr.AI: Ashler', 'notes.txt')).toBe('text');
  });
});

// Catches: `lexicon import` has two modes on one command and each ignored the
// other's options (a file import ran with --sources, --yes or --limit as if
// they were not there; --guided ignored --category), and a positional format
// silently beat a different --format.
describe('lexicon import option conflicts', () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.clearAllMocks();
  });

  it('importOptionConflict names the stray options for each mode', () => {
    expect(importOptionConflict(undefined, {})).toBeUndefined();
    expect(importOptionConflict('csv', { format: 'csv' })).toBeUndefined();
    expect(importOptionConflict('text', { format: 'csv' })).toBe('the format is given twice ("text" and --format "csv"); pass one of them');
    expect(importOptionConflict(undefined, { sources: 'github', yes: true })).toBe(
      '--sources, --yes apply only with --guided; add --guided, or drop them to import a file',
    );
    expect(importOptionConflict(undefined, { limit: '5' })).toBe('--limit applies only with --guided; add --guided, or drop it to import a file');
    expect(importOptionConflict(undefined, { guided: true, sources: 'github', limit: '5', yes: true, previewId: 'a', accept: 'b' })).toBeUndefined();
    expect(importOptionConflict(undefined, { guided: true, category: 'brand' })).toBe('--category applies to a file import, not to --guided; drop it');
    expect(importOptionConflict('csv', { guided: true, source: 'import' })).toBe('--source, the format argument apply to a file import, not to --guided; drop them');
    // Shared options are fine in either mode.
    expect(importOptionConflict(undefined, { guided: true, dryRun: true, project: true, json: true })).toBeUndefined();
    expect(importOptionConflict(undefined, { dryRun: true, project: true, json: true, category: 'brand', source: 'import' })).toBeUndefined();
  });

  async function run(args: string[]): Promise<ReturnType<typeof makeIO>> {
    const io = makeIO();
    const program = new Command().exitOverride().option('--cwd <dir>');
    registerImportCommands(program, io);
    await program.parseAsync(args, { from: 'user' });
    return io;
  }

  it('the command refuses them before reading anything, with JSON on stdout under --json', async () => {
    const io = await run(['import', 'names.txt', 'text', '--format', 'csv', '--json']);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(io.out)).toEqual({
      ok: false,
      error: 'the format is given twice ("text" and --format "csv"); pass one of them',
      nextStep: 'see the usage: lexicon import --help',
    });
    expect(store.addTerm).not.toHaveBeenCalled();

    process.exitCode = undefined;
    const stray = await run(['import', 'names.txt', '--sources', 'github', '--yes']);
    expect(process.exitCode).toBe(1);
    expect(stray.out).toBe('');
    expect(stray.err).toContain('lexicon: --sources, --yes apply only with --guided');
    expect(store.addTerm).not.toHaveBeenCalled();
  });
});
