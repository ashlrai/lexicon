/**
 * Minimal RFC 4180 CSV reader shared by the Wispr and generic CSV importers.
 * Handles quoted fields, doubled-quote escapes, embedded newlines, CRLF, a
 * leading BOM and a semicolon or tab separator. No dependency; dictionary exports are small.
 */
import { stripBom } from '../../util/text.js';
import { actionableError } from '../../util/errors.js';

export interface CsvRecord {
  /** 1-based line number where the record starts (after BOM stripping). */
  line: number;
  fields: string[];
}

/**
 * The field separator of `text`, from its first non-blank line: a comma when
 * the line has one outside quotes, else a tab or a semicolon when it has one
 * of those. Excel writes `;` in every locale whose decimal mark is a comma,
 * and "Text (Tab delimited)" writes tabs; read as comma-separated, each whole
 * line of such a file (header included) was imported as one term.
 */
function sniffDelimiter(text: string): ',' | ';' | '\t' {
  const first = /[^\r\n]+/.exec(text)?.[0] ?? '';
  let found: ';' | '\t' | undefined;
  let inQuotes = false;
  for (const ch of first) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (inQuotes) continue;
    else if (ch === ',') return ',';
    else if (ch === '\t') found = '\t';
    else if (ch === ';') found ??= ';';
  }
  return found ?? ',';
}

/**
 * Parse CSV text into records. Blank lines are dropped. Semicolon- and
 * tab-separated files are read too (see `sniffDelimiter`).
 *
 * Throws when a quoted field never closes. RFC 4180 has no reading for that,
 * and the lenient one (the field runs to the end of the input) folded every
 * row after a stray `"` into a single term, so a 300-row dictionary imported
 * as one garbled canonical with no error.
 */
export function parseCsv(content: string): CsvRecord[] {
  const text = stripBom(content);
  const delimiter = sniffDelimiter(text);
  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let field = '';
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;
  let sawQuote = false;
  let quoteLine = 1;

  const endField = (): void => {
    fields.push(field);
    field = '';
    sawQuote = false;
  };
  const endRecord = (): void => {
    endField();
    const blank = fields.length === 1 && fields[0] === '';
    if (!blank) records.push({ line: recordLine, fields });
    fields = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === '' && !sawQuote) {
      inQuotes = true;
      sawQuote = true;
      quoteLine = line;
    } else if (ch === delimiter) {
      endField();
    } else if (ch === '\r') {
      // CRLF or lone CR both end the record.
      if (text[i + 1] === '\n') i++;
      endRecord();
      line++;
      recordLine = line;
    } else if (ch === '\n') {
      endRecord();
      line++;
      recordLine = line;
    } else {
      field += ch;
    }
  }
  if (inQuotes) {
    throw actionableError(
      `the quoted field that opens on line ${quoteLine} never closes, so every line after it would be read as part of it; ` +
        'close the quote (a quote inside a quoted field is written as "")',
      `fix line ${quoteLine} in an editor, then preview the file with: lexicon import <file> --dry-run; nothing was imported`,
    );
  }
  if (field !== '' || fields.length > 0 || sawQuote) endRecord();
  return records;
}
