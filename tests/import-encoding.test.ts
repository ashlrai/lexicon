import { describe, expect, it } from 'vitest';
import { REPLACEMENT_CHAR, decodeImportBytes, detectImportEncoding } from '../src/core/importers/index.js';

const utf16le = (s: string, bom = false) => Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(s, 'utf16le')]);
const utf16be = (s: string, bom = false) => Buffer.concat([bom ? Buffer.from([0xfe, 0xff]) : Buffer.alloc(0), Buffer.from(s, 'utf16le').swap16()]);
const SAMPLE = 'canonical,aliases\nCafé,"cafay"\nAshlr.AI,Ashler\n';

describe('decodeImportBytes: what an import file may be written in', () => {
  it('reads UTF-8 byte for byte, keeping a BOM for the parsers to strip', () => {
    expect(decodeImportBytes(Buffer.from(SAMPLE, 'utf8'))).toEqual({ text: SAMPLE, encoding: 'utf-8' });
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(SAMPLE)]);
    expect(decodeImportBytes(withBom).text).toBe('﻿' + SAMPLE);
  });

  it('reads UTF-16 in either byte order, with or without a BOM, without a BOM leaking into the text', () => {
    for (const bytes of [utf16le(SAMPLE, true), utf16le(SAMPLE), utf16be(SAMPLE, true), utf16be(SAMPLE)]) {
      const { text, encoding } = decodeImportBytes(bytes);
      expect(text).toBe(SAMPLE);
      expect(encoding).toMatch(/^utf-16(le|be)$/);
    }
    expect(decodeImportBytes(utf16le(SAMPLE, true)).encoding).toBe('utf-16le');
    expect(decodeImportBytes(utf16be(SAMPLE, true)).encoding).toBe('utf-16be');
  });

  it('keeps non-ASCII letters in UTF-16 (the PowerShell Out-File case)', () => {
    expect(decodeImportBytes(utf16le('Zoë, Ångström, 日本語\n', true)).text).toBe('Zoë, Ångström, 日本語\n');
  });

  it('refuses Latin-1 and Windows-1252 by name instead of storing a replacement character', () => {
    const latin1 = Buffer.from('Caf\xe9,cafay\n', 'latin1');
    expect(detectImportEncoding(latin1)).toBe('not-utf-8');
    let message = '';
    try {
      decodeImportBytes(latin1, { path: '/tmp/words.csv' });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('/tmp/words.csv is not UTF-8 text');
    expect(message).toContain(REPLACEMENT_CHAR);
    expect(message).toContain('iconv -f WINDOWS-1252 -t UTF-8 < /tmp/words.csv | lexicon import - --dry-run');
  });

  it('quotes the input filename literally in the conversion preview', () => {
    const decode = () => decodeImportBytes(Buffer.from([0xe9]), { path: '/tmp/$draft [words].csv' });
    expect(decode).toThrow("iconv -f WINDOWS-1252 -t UTF-8 < '/tmp/$draft [words].csv' | lexicon import - --dry-run");
    expect(decode).toThrow("Get-Content -Raw -Encoding 1252 -LiteralPath '/tmp/$draft [words].csv' | " +
      "Out-File -Encoding utf8 -NoNewline -NoClobber -LiteralPath '/tmp/$draft [words].csv.utf8.txt'");
  });

  it('rejects unpaired UTF-16 surrogates and preserves supplementary characters in both byte orders', () => {
    for (const encode of [utf16le, utf16be]) {
      for (const broken of ['term\uD800', '\uDC00term']) {
        expect(() => decodeImportBytes(encode(broken, true), { path: 'words.txt' })).toThrow(/words\.txt.*invalid UTF-16/);
      }
      expect(decodeImportBytes(encode('term🪶', true)).text).toBe('term🪶');
    }
  });

  it('names stdin, and gives a pipe recipe, when there is no file', () => {
    expect(() => decodeImportBytes(Buffer.from([0x43, 0xe9]), { label: 'standard input' })).toThrow(/^standard input is not UTF-8 text[\s\S]*before piping it in/);
    expect(() => decodeImportBytes(Buffer.from([0x43, 0xe9]))).toThrow(/^the input is not UTF-8 text/);
  });

  it('refuses UTF-32 and binary data with their own explanations', () => {
    const utf32le = Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]);
    expect(detectImportEncoding(utf32le)).toBe('utf-32le');
    expect(detectImportEncoding(Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x41]))).toBe('utf-32be');
    expect(() => decodeImportBytes(utf32le, { path: 'a.txt' })).toThrow(/a\.txt is UTF-32 text/);
    expect(() => decodeImportBytes(utf32le, { path: 'a.txt' })).toThrow(/-Encoding utf32 -LiteralPath/);
    expect(() => decodeImportBytes(Buffer.from([0, 0, 0xfe, 0xff]), { path: 'a.txt' })).toThrow(/-Encoding bigendianutf32 -LiteralPath/);
    const binary = Buffer.from('PK\x03\x04\x00\x01binary', 'latin1');
    expect(detectImportEncoding(binary)).toBe('not-text');
    expect(() => decodeImportBytes(binary, { label: 'the zip' })).toThrow(/the zip is not a text file \(it contains NUL bytes or other control characters\)/);
  });

  it('refuses UTF-16 cut in the middle of a code unit rather than guessing the last letter', () => {
    expect(() => decodeImportBytes(utf16le('Ashlr', true).subarray(0, -1), { path: 'cut.txt' })).toThrow(/cut\.txt is incomplete UTF-16/);
  });

  it('calls a binary file of odd length a binary file, not a cut-off export', () => {
    // NULs on every other byte pass the UTF-16 guess; the odd length used to be blamed.
    const odd = Buffer.from([0x41, 0x00, 0x01, 0x00, 0x02]);
    expect(() => decodeImportBytes(odd, { path: 'blob.dat' })).toThrow(/blob\.dat is not a text file/);
    expect(() => decodeImportBytes(utf16le('Ashlr', true).subarray(0, -1), { path: 'cut.txt' })).toThrow(/incomplete UTF-16/);
  });

  it('accepts a file whose author really wrote U+FFFD, and the empty file', () => {
    expect(decodeImportBytes(Buffer.from(`a${REPLACEMENT_CHAR}b`)).text).toBe(`a${REPLACEMENT_CHAR}b`);
    expect(decodeImportBytes(Buffer.alloc(0))).toEqual({ text: '', encoding: 'utf-8' });
  });

  it('takes a plain Uint8Array, not only a Buffer', () => {
    expect(decodeImportBytes(new Uint8Array(Buffer.from('Ashlr.AI')))).toEqual({ text: 'Ashlr.AI', encoding: 'utf-8' });
  });
});
