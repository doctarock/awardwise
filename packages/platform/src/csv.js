/**
 * CSV (RFC 4180) reading and writing. Pure, no dependencies.
 *
 * Reading: quoted fields may contain commas, quotes ("") and line breaks;
 * CRLF and LF line endings are both accepted; a leading UTF-8 BOM is
 * dropped. A malformed quote is an error, never guessed around.
 *
 * Writing: every field is quoted when needed. Text that a spreadsheet would
 * run as a formula (starting with = + - @, tab or carriage return) is
 * prefixed with an apostrophe, so an exported report can't carry a formula
 * written by someone else (CSV injection).
 */

export class CsvError extends Error {
  constructor(message, line) {
    super(`${message} (line ${line})`);
    this.line = line;
  }
}

/** @returns {string[][]} rows of fields; blank lines are skipped. */
export function parseCsv(text, { maxRows = Infinity } = {}) {
  const src = text.startsWith('﻿') ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let wasQuoted = false;
  let line = 1;
  const endField = () => {
    row.push(field);
    field = '';
    wasQuoted = false;
  };
  const endRow = () => {
    endField();
    if (!(row.length === 1 && row[0] === '')) {
      rows.push(row);
      if (rows.length > maxRows) throw new CsvError(`more than ${maxRows} rows`, line);
    }
    row = [];
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
          const next = src[i + 1];
          if (next !== undefined && next !== ',' && next !== '\n' && next !== '\r') throw new CsvError('unexpected text after a closing quote', line);
        }
      } else {
        if (ch === '\n') line++;
        field += ch;
      }
    } else if (ch === '"') {
      if (field !== '' || wasQuoted) throw new CsvError('a quote inside an unquoted field', line);
      quoted = true;
      wasQuoted = true;
    } else if (ch === ',') {
      endField();
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      endRow();
      line++;
    } else {
      field += ch;
    }
  }
  if (quoted) throw new CsvError('a quoted field is not closed', line);
  if (field !== '' || row.length) endRow();
  return rows;
}

/**
 * Parse a CSV with a header row into objects keyed by header. Headers are
 * matched case-insensitively against `columns` (canonical names); unknown
 * headers are reported, never silently dropped.
 */
export function parseCsvRecords(text, { columns, maxRows = 1000 }) {
  let rows;
  try {
    rows = parseCsv(text, { maxRows: maxRows + 1 }); // + the header row
  } catch (err) {
    if (err instanceof CsvError && /^more than/.test(err.message)) throw new CsvError(`more than ${maxRows} rows after the header`, err.line);
    throw err;
  }
  if (rows.length === 0) throw new CsvError('the file is empty', 1);
  const canonical = new Map(columns.map((c) => [c.toLowerCase(), c]));
  const header = rows[0].map((h) => h.trim());
  const unknown = header.filter((h) => !canonical.has(h.toLowerCase()));
  if (unknown.length) throw new CsvError(`unknown column(s): ${unknown.join(', ')}. Expected: ${columns.join(', ')}`, 1);
  const keys = header.map((h) => canonical.get(h.toLowerCase()));
  const dup = keys.filter((k, i) => keys.indexOf(k) !== i);
  if (dup.length) throw new CsvError(`duplicate column(s): ${[...new Set(dup)].join(', ')}`, 1);
  return rows.slice(1).map((fields, i) => {
    if (fields.length !== keys.length) throw new CsvError(`expected ${keys.length} fields, found ${fields.length}`, i + 2);
    return Object.fromEntries(keys.map((k, j) => [k, fields[j]]));
  });
}

const FORMULA = /^[=+\-@\t\r]/;

export function csvField(value) {
  if (value === null || value === undefined) return '';
  let s = String(value);
  if (FORMULA.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** @param {string[]} header @param {unknown[][]} rows */
export function toCsv(header, rows) {
  return [header, ...rows].map((r) => r.map(csvField).join(',')).join('\r\n') + '\r\n';
}
