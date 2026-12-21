/**
 * What encoding an import file is in, decided from its bytes before a single
 * term is parsed.
 *
 * `lexicon import` used to read every file as UTF-8. Two of the encodings a
 * Windows user produces without meaning to are not UTF-8: PowerShell's
 * `Out-File` and Notepad's "Unicode" option write UTF-16LE, and an older
 * editor writes Latin-1 or Windows-1252. Reading either as UTF-8 is lossy:
 * every byte that is not valid UTF-8 becomes U+FFFD, so "Café" arrives as
 * "Caf�" and a tool whose entire job is spelling silently records the
 * wrong spelling. Storing a replacement character is the worst outcome
 * available here, so it is the one outcome this module makes impossible.
 *
 * UTF-16 is unambiguous (a byte-order mark, or a NUL in every other byte), so
 * it is decoded rather than refused. An 8-bit encoding is not: Latin-1,
 * Windows-1252 and KOI8-R are the same bytes meaning different letters, and
 * guessing would trade a visible error for a silent wrong answer. Those are
 * refused by name, with the command that converts them.
 *
 * Pure: bytes in, string out. No IO, no env, no logging.
 */
import { stripBom } from '../../util/text.js';
import { actionableError } from '../../util/errors.js';
import { commandLine, posixShellWord, powerShellWord } from '../../util/shell.js';
import { sanitizeForDisplayMax } from '../schema.js';

/** Encodings `lexicon import` reads. A UTF-8 BOM decodes as UTF-8 and is left to the parsers, which already strip it. */
export type ImportEncoding = 'utf-8' | 'utf-16le' | 'utf-16be';

/** Encodings `lexicon import` refuses, each with its own explanation. */
export type UnsupportedImportEncoding = 'utf-32le' | 'utf-32be' | 'not-utf-8' | 'not-text';

export interface DecodedImport {
  text: string;
  encoding: ImportEncoding;
}

/** Where the bytes came from, for the error message. */
export interface ImportSource {
  /** Path of the file being imported, when there is one. Used in the conversion commands. */
  path?: string;
  /** How to name the input in an error message. Defaults to `path`, else "the input". */
  label?: string;
}

/** U+FFFD, what a lossy UTF-8 decode leaves behind. Exported so callers can say the same thing. */
export const REPLACEMENT_CHAR = '�';

/** How many bytes the UTF-16 guess looks at. A dictionary export is homogeneous; the first page is representative. */
const SAMPLE_BYTES = 4096;

function toBuffer(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  return prefix.every((b, i) => bytes[i] === b);
}

/**
 * UTF-16 without a BOM, which is what a file gets when it is concatenated or
 * re-saved: in mostly-ASCII text every other byte is NUL, on the high side for
 * little-endian and the low side for big-endian. Half the pairs having a NUL
 * in the same position is far past anything real UTF-8 produces (UTF-8 text
 * has no NUL at all).
 */
function looksLikeUtf16(bytes: Uint8Array): 'utf-16le' | 'utf-16be' | undefined {
  const limit = Math.min(bytes.length, SAMPLE_BYTES) & ~1;
  if (limit < 2) return undefined;
  let evenNul = 0;
  let oddNul = 0;
  for (let i = 0; i < limit; i += 2) {
    if (bytes[i] === 0) evenNul++;
    if (bytes[i + 1] === 0) oddNul++;
  }
  const threshold = Math.max(1, Math.floor(limit / 2 / 2));
  if (oddNul > evenNul && oddNul >= threshold) return 'utf-16le';
  if (evenNul > oddNul && evenNul >= threshold) return 'utf-16be';
  return undefined;
}

/**
 * True when every byte is a valid UTF-8 sequence. Decoding and re-encoding is
 * the check: Node replaces each invalid byte with U+FFFD, which re-encodes to
 * three different bytes, so a round trip that differs is exactly a round trip
 * that lost something. A file that genuinely contains U+FFFD round-trips and
 * is accepted, which is correct: those bytes were the author's choice.
 */
function isUtf8(bytes: Uint8Array): boolean {
  const buf = toBuffer(bytes);
  return Buffer.compare(Buffer.from(buf.toString('utf8'), 'utf8'), buf) === 0;
}

export function detectImportEncoding(bytes: Uint8Array): ImportEncoding | UnsupportedImportEncoding {
  // UTF-32LE starts with the UTF-16LE mark, so it has to be ruled out first.
  if (startsWith(bytes, [0xff, 0xfe, 0x00, 0x00])) return 'utf-32le';
  if (startsWith(bytes, [0x00, 0x00, 0xfe, 0xff])) return 'utf-32be';
  if (startsWith(bytes, [0xff, 0xfe])) return 'utf-16le';
  if (startsWith(bytes, [0xfe, 0xff])) return 'utf-16be';
  const guess = looksLikeUtf16(bytes);
  if (guess) return guess;
  // A NUL is valid UTF-8 (U+0000) but never valid in a dictionary: it would
  // survive decoding and die later against the schema's control-character
  // rule, naming the destination file instead of this one.
  if (bytes.includes(0)) return 'not-text';
  return isUtf8(bytes) ? 'utf-8' : 'not-utf-8';
}

function sourceName(source: ImportSource): string {
  return source.label ?? source.path ?? 'the input';
}

/** The dry-run command for this input, or a placeholder when it came from a pipe. */
function importPreview(source: ImportSource): string {
  return source.path === undefined ? 'lexicon import <file> --dry-run' : commandLine(['lexicon', 'import', source.path, '--dry-run']);
}

/**
 * A C0 control other than tab, line feed and carriage return. No dictionary
 * format has one, and a UTF-16 decode of a binary file (a Mach-O or ELF
 * executable has a NUL in about every other byte, so it passes the UTF-16
 * guess) is full of them.
 */
// eslint-disable-next-line no-control-regex
const BINARY_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

/** The conversion recipe, or the stdin equivalent when there is no file to name. */
function howToConvert(source: ImportSource, from: 'UTF-32LE' | 'UTF-32BE' | 'WINDOWS-1252'): string {
  const p = source.path;
  if (p === undefined) {
    return `Convert it to UTF-8 before piping it in, for example with \`iconv -f ${from} -t UTF-8\`.`;
  }
  const saveCopy = 'Open the export using its original encoding and save a UTF-8 copy.';
  if (sanitizeForDisplayMax(p, Infinity) !== p) return saveCopy;
  const psEncoding = { 'UTF-32LE': 'utf32', 'UTF-32BE': 'bigendianutf32', 'WINDOWS-1252': '1252' }[from];
  return [
    `${saveCopy} If the source encoding is ${from}, you can also use these commands.`,
    `  POSIX shell preview: iconv -f ${from} -t UTF-8 < ${posixShellWord(p)} | lexicon import - --dry-run`,
    `  PowerShell 7: Get-Content -Raw -Encoding ${psEncoding} -LiteralPath ${powerShellWord(p)} | ` +
      `Out-File -Encoding utf8 -NoNewline -NoClobber -LiteralPath ${powerShellWord(p + '.utf8.txt')}`,
  ].join('\n');
}

/** The step after a refused encoding: convert, then preview the converted copy before importing it. */
const CONVERT_NEXT_STEP = 'save a UTF-8 copy (the commands above convert one), then preview that copy before importing it: lexicon import <utf8-copy> --dry-run';

/**
 * The refusal. It names the input file, because the file the user chose is the
 * one they can act on: the old failure surfaced from the schema and named the
 * destination lexicon, blaming a file they never touched.
 */
export function importEncodingError(source: ImportSource, encoding: UnsupportedImportEncoding): Error {
  const name = sourceName(source);
  switch (encoding) {
    case 'utf-32le':
    case 'utf-32be':
      return actionableError(
        `${name} is UTF-32 text, which lexicon does not read.\n${howToConvert(source, encoding === 'utf-32le' ? 'UTF-32LE' : 'UTF-32BE')}`,
        CONVERT_NEXT_STEP,
      );
    case 'not-text':
      return actionableError(
        `${name} is not a text file (it contains NUL bytes or other control characters), so lexicon cannot import it. ` +
          'If it is a Unicode export, save it as UTF-8 and import that.',
        `pass the dictionary export itself (CSV, JSON, YAML, plist, Markdown or plain text), not an app, archive or database; preview it first: ${importPreview(source)}`,
      );
    default:
      return actionableError(
        `${name} is not UTF-8 text, most likely Latin-1 or Windows-1252, and lexicon will not guess which. ` +
          `Importing it as UTF-8 would store the wrong spelling: an accented letter such as é becomes "${REPLACEMENT_CHAR}".\n` +
          howToConvert(source, 'WINDOWS-1252'),
        CONVERT_NEXT_STEP,
      );
  }
}

/**
 * Decode an import file. UTF-8 (with or without a BOM) and UTF-16 (either
 * endianness, with or without a BOM) come back as text; anything else throws
 * the message above. Never returns a string that a lossy decode invented.
 */
export function decodeImportBytes(bytes: Uint8Array, source: ImportSource = {}): DecodedImport {
  const encoding = detectImportEncoding(bytes);
  const buf = toBuffer(bytes);
  switch (encoding) {
    case 'utf-8':
      // Byte-identical to what readFile(path, 'utf8') used to return, BOM and all.
      return { text: buf.toString('utf8'), encoding };
    case 'utf-16le':
    case 'utf-16be': {
      const complete = buf.subarray(0, buf.length - (buf.length % 2));
      const le = encoding === 'utf-16le' ? complete : Buffer.from(complete).swap16();
      const text = stripBom(le.toString('utf16le'));
      // Check complete units first: binaries can pass the NUL-pattern guess at either length.
      if (BINARY_CONTROL.test(text)) throw importEncodingError(source, 'not-text');
      if (buf.length % 2 !== 0) {
        throw actionableError(
          `${sourceName(source)} is incomplete UTF-16 text: its final code unit is missing a byte. ` +
            'Save or export a complete UTF-8 or UTF-16 copy before importing.',
          `the file was cut short (an interrupted copy or download): export it again from the app, then preview it with: ${importPreview(source)}`,
        );
      }
      // With the Unicode flag, valid surrogate pairs are one code point outside this range.
      if (/[\uD800-\uDFFF]/u.test(text)) {
        throw actionableError(
          `${sourceName(source)} contains invalid UTF-16 text: an unpaired surrogate. ` +
            'Save or export a complete UTF-8 or UTF-16 copy before importing.',
          `the file is damaged text, not a dictionary export: export it again from the app, then preview it with: ${importPreview(source)}`,
        );
      }
      return { text, encoding };
    }
    default:
      throw importEncodingError(source, encoding);
  }
}
