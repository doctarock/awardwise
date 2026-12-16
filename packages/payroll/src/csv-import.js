/**
 * Payroll CSV import planning (Milestone 013, ADR-0028). Pure: text in,
 * canonical rows and problems out; nothing is written here.
 *
 * Any payroll system's export can be read: a column mapping names, for each
 * canonical field, the header that holds it. Headers the mapping does not
 * name are ignored (the file itself is kept verbatim as the raw payload).
 * With no mapping, headers equal to the canonical field names are used.
 *
 * Two kinds of file:
 *   pay_lines    one pay line per row: employee, pay code, amount (units, rate)
 *   timesheets   one shift per row: employee, start, end, unpaid break times
 *
 * The pay run of a row is its payRunId column, or else its period (columns,
 * or the period given with the import). Every row of a pay run must agree on
 * the period.
 *
 * Nothing is guessed:
 *   - dates are YYYY-MM-DD or DD/MM/YYYY (Australian order; never MM/DD);
 *   - times are 24-hour HH:MM; a shift whose end time is not after its start
 *     time ends the next day;
 *   - amounts keep at most 2 decimal places ($ and thousands separators are
 *     allowed); more is a problem, never rounded;
 *   - unpaid breaks are times ("12:00-12:30; 15:00-15:10"), not minutes, because
 *     where a break falls changes which penalty applies.
 */
import { CsvError, parseCsv } from '#platform/csv.js';
import { isValidDate } from '#platform/validation.js';

export const IMPORT_KINDS = Object.freeze(['pay_lines', 'timesheets']);
export const MAX_IMPORT_ROWS = 20000;

const COMMON = {
  employeeId: { required: true, label: 'employee identifier (usually the employee number)' },
  employeeName: { label: 'employee name' },
  payRunId: { label: 'pay run identifier' },
  periodStart: { label: 'pay period start date' },
  periodEnd: { label: 'pay period end date' },
  paymentDate: { label: 'payment date' },
};
export const FIELDS = Object.freeze({
  pay_lines: Object.freeze({
    ...COMMON,
    payCode: { required: true, label: 'pay code (earnings or pay category code)' },
    payCodeName: { label: 'pay code name' },
    description: { label: 'line description' },
    units: { label: 'units or hours' },
    rate: { label: 'rate per unit' },
    amount: { required: true, label: 'amount paid' },
  }),
  timesheets: Object.freeze({
    ...COMMON,
    date: { label: 'shift date (when start and end are times only)' },
    start: { required: true, label: 'shift start (date and time, or time with the date column)' },
    end: { required: true, label: 'shift end (date and time, or time)' },
    breaks: { label: 'unpaid break times, e.g. 12:00-12:30; 15:00-15:10' },
  }),
});

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const AU_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const TIME = /^(\d{1,2}):(\d{2})(?::00)?$/;
const MONEY = /^-?\d{1,10}(\.\d{1,2})?$/;
const QUANTITY = /^-?\d{1,8}(\.\d{1,4})?$/;

/** YYYY-MM-DD or DD/MM/YYYY → YYYY-MM-DD, or null. */
export function parseDate(text) {
  const s = String(text ?? '').trim();
  let iso = null;
  if (ISO_DATE.test(s)) iso = s;
  else {
    const m = AU_DATE.exec(s);
    if (m) iso = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }
  return iso && isValidDate(iso) ? iso : null;
}

function parseTime(text) {
  const m = TIME.exec(String(text ?? '').trim());
  if (!m) return null;
  const [h, min] = [Number(m[1]), Number(m[2])];
  return h <= 23 && min <= 59 ? `${String(h).padStart(2, '0')}:${m[2]}` : null;
}

/** "date time", "dateTtime" or a time alone (with a fallback date) → { date, time } or null. */
function parseDateTime(text, fallbackDate) {
  const s = String(text ?? '').trim();
  const parts = s.split(/[T ]+/);
  if (parts.length === 2) {
    const date = parseDate(parts[0]);
    const time = parseTime(parts[1]);
    return date && time ? { date, time, timeOnly: false } : null;
  }
  const time = parseTime(s);
  return time && fallbackDate ? { date: fallbackDate, time, timeOnly: true } : null;
}

const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const local = (date, time) => `${date}T${time}`;

/** Money: optional $, thousands separators; at most 2 decimal places. → "-12.50" or null. */
export function parseMoney(text) {
  const s = String(text ?? '').trim().replace(/^(-?)\$/, '$1').replace(/,(?=\d{3}(\D|$))/g, '');
  return MONEY.test(s) ? normaliseDecimal(s) : null;
}

function parseQuantity(text) {
  const s = String(text ?? '').trim().replace(/,(?=\d{3}(\D|$))/g, '');
  return QUANTITY.test(s) ? normaliseDecimal(s) : null;
}

function normaliseDecimal(s) {
  const neg = s.startsWith('-');
  const [i, f = ''] = (neg ? s.slice(1) : s).split('.');
  const int = i.replace(/^0+(?=\d)/, '');
  const out = f ? `${int}.${f}` : int;
  return neg && /[1-9]/.test(out) ? `-${out}` : out;
}

/** A mapping that uses headers equal to the canonical field names (case-insensitive). */
export function defaultMapping(kind, headers) {
  const byLower = new Map(headers.map((h) => [h.trim().toLowerCase(), h.trim()]));
  const mapping = {};
  for (const field of Object.keys(FIELDS[kind])) {
    const h = byLower.get(field.toLowerCase());
    if (h) mapping[field] = h;
  }
  return mapping;
}

/** Problems with a mapping for these headers (empty when it can be used). */
export function mappingProblems(kind, mapping, headers, { periodGiven }) {
  const problems = [];
  const fields = FIELDS[kind];
  const present = new Set(headers.map((h) => h.trim().toLowerCase()));
  for (const [field, header] of Object.entries(mapping ?? {})) {
    if (!fields[field]) problems.push({ line: 1, field, message: `is not a ${kind} field. Fields: ${Object.keys(fields).join(', ')}` });
    else if (typeof header !== 'string' || !header.trim()) problems.push({ line: 1, field, message: 'must name a column' });
    else if (!present.has(header.trim().toLowerCase())) problems.push({ line: 1, field, message: `names the column "${header}", which is not in the file` });
  }
  for (const [field, spec] of Object.entries(fields)) {
    if (spec.required && !mapping?.[field]) problems.push({ line: 1, field, message: `needs a column: the ${spec.label}` });
  }
  const periodMapped = Boolean(mapping?.periodStart) || Boolean(mapping?.periodEnd);
  if (periodMapped && !(mapping.periodStart && mapping.periodEnd)) problems.push({ line: 1, field: 'periodStart', message: 'periodStart and periodEnd are mapped together' });
  if (periodMapped && periodGiven) problems.push({ line: 1, field: 'period', message: 'give the pay period either as columns or with the import, not both' });
  if (!periodMapped && !periodGiven) problems.push({ line: 1, field: 'period', message: 'the pay period is needed: map periodStart and periodEnd, or give the period with the import' });
  return problems;
}

function parseBreaks(text, shiftStart, shiftEnd, problems, line) {
  const s = String(text ?? '').trim();
  if (!s) return [];
  const out = [];
  for (const part of s.split(';').map((p) => p.trim()).filter(Boolean)) {
    const m = /^(\S+)\s*-\s*(\S+)$/.exec(part);
    const bs = m && parseTime(m[1]);
    const be = m && parseTime(m[2]);
    if (!bs || !be) {
      problems.push({ line, field: 'breaks', message: `"${part}" is not a break time range like 12:00-12:30` });
      continue;
    }
    // A break falls within the shift: on the start date, or the next day for a shift past midnight.
    let start = local(shiftStart.slice(0, 10), bs);
    if (start < shiftStart) start = local(addDays(shiftStart.slice(0, 10), 1), bs);
    let end = local(start.slice(0, 10), be);
    if (end <= start) end = local(addDays(start.slice(0, 10), 1), be);
    if (start < shiftStart || end > shiftEnd) {
      problems.push({ line, field: 'breaks', message: `the break ${part} is not within the shift` });
      continue;
    }
    out.push({ start, end });
  }
  out.sort((a, b) => (a.start < b.start ? -1 : 1));
  for (let i = 1; i < out.length; i++) {
    if (out[i].start < out[i - 1].end) problems.push({ line, field: 'breaks', message: 'breaks overlap' });
  }
  return out;
}

/**
 * @param {string} csv
 * @param {{ kind: 'pay_lines'|'timesheets', mapping?: Record<string,string>|null, period?: { start: string, end: string, paymentDate?: string|null }|null }} options
 * @returns {{ kind, headers: string[], mapping: object, payRuns: { externalId, periodStart, periodEnd, paymentDate }[], rows: object[], problems: { line, field, message }[] }}
 */
export function planPayrollImport(csv, { kind, mapping = null, period = null }) {
  const empty = (problems, headers = [], m = mapping ?? {}) => ({ kind, headers, mapping: m, payRuns: [], rows: [], problems });
  if (!IMPORT_KINDS.includes(kind)) return empty([{ line: 0, field: 'kind', message: `must be one of: ${IMPORT_KINDS.join(', ')}` }]);
  let table;
  try {
    table = parseCsv(csv, { maxRows: MAX_IMPORT_ROWS + 1 });
  } catch (err) {
    if (!(err instanceof CsvError)) throw err;
    const message = /^more than/.test(err.message) ? `more than ${MAX_IMPORT_ROWS} rows after the header` : err.message.replace(/ \(line \d+\)$/, '');
    return empty([{ line: err.line, field: null, message }]);
  }
  if (table.length === 0) return empty([{ line: 1, field: null, message: 'the file is empty' }]);
  const headers = table[0].map((h) => h.trim());
  const dup = headers.filter((h, i) => h && headers.findIndex((x) => x.toLowerCase() === h.toLowerCase()) !== i);
  if (dup.length) return empty([{ line: 1, field: null, message: `duplicate column(s): ${[...new Set(dup)].join(', ')}` }], headers);
  const used = mapping && Object.keys(mapping).length ? mapping : defaultMapping(kind, headers);

  const problems = [];
  let fixedPeriod = null;
  if (period) {
    const start = parseDate(period.start);
    const end = parseDate(period.end);
    const paymentDate = period.paymentDate ? parseDate(period.paymentDate) : null;
    if (!start) problems.push({ line: 0, field: 'period.start', message: 'must be a date (YYYY-MM-DD or DD/MM/YYYY)' });
    if (!end) problems.push({ line: 0, field: 'period.end', message: 'must be a date (YYYY-MM-DD or DD/MM/YYYY)' });
    if (period.paymentDate && !paymentDate) problems.push({ line: 0, field: 'period.paymentDate', message: 'must be a date (YYYY-MM-DD or DD/MM/YYYY)' });
    if (start && end && end < start) problems.push({ line: 0, field: 'period.end', message: 'must not be before the start' });
    fixedPeriod = { start, end, paymentDate };
  }
  problems.push(...mappingProblems(kind, used, headers, { periodGiven: Boolean(period) }));
  if (problems.length) return empty(problems, headers, used);
  if (table.length === 1) return empty([{ line: 1, field: null, message: 'the file has a header row but no rows' }], headers, used);

  const index = Object.fromEntries(Object.entries(used).map(([f, h]) => [f, headers.findIndex((x) => x.toLowerCase() === h.trim().toLowerCase())]));
  const payRuns = new Map();
  const rows = [];
  table.slice(1).forEach((fields, i) => {
    const line = i + 2;
    if (fields.length !== headers.length) {
      problems.push({ line, field: null, message: `expected ${headers.length} fields, found ${fields.length}` });
      return;
    }
    const cell = (f) => (index[f] === undefined ? '' : fields[index[f]].trim());
    const need = (f) => {
      const v = cell(f);
      if (!v) problems.push({ line, field: f, message: 'is empty' });
      return v;
    };
    const date = (f) => {
      const v = cell(f);
      if (!v) return null;
      const d = parseDate(v);
      if (!d) problems.push({ line, field: f, message: `"${v}" is not a date (YYYY-MM-DD or DD/MM/YYYY)` });
      return d;
    };
    const tooLong = (f, v, max) => {
      if (v.length > max) problems.push({ line, field: f, message: `is longer than ${max} characters` });
    };

    const employeeId = need('employeeId');
    tooLong('employeeId', employeeId, 100);
    const employeeName = cell('employeeName') || null;
    if (employeeName) tooLong('employeeName', employeeName, 200);

    // The pay run of the row.
    let periodStart;
    let periodEnd;
    let paymentDate;
    if (fixedPeriod) {
      ({ start: periodStart, end: periodEnd, paymentDate } = fixedPeriod);
      if (!paymentDate) paymentDate = date('paymentDate');
    } else {
      periodStart = need('periodStart') ? date('periodStart') : null;
      periodEnd = need('periodEnd') ? date('periodEnd') : null;
      paymentDate = date('paymentDate');
    }
    if (periodStart && periodEnd && periodEnd < periodStart) problems.push({ line, field: 'periodEnd', message: 'is before the period start' });
    const payRunId = cell('payRunId') || (periodStart && periodEnd ? `period:${periodStart}..${periodEnd}` : null);
    if (used.payRunId && !cell('payRunId')) problems.push({ line, field: 'payRunId', message: 'is empty' });
    if (payRunId) tooLong('payRunId', payRunId, 200);
    if (payRunId && periodStart && periodEnd) {
      const run = payRuns.get(payRunId);
      if (!run) payRuns.set(payRunId, { externalId: payRunId, periodStart, periodEnd, paymentDate: paymentDate ?? null, firstLine: line });
      else if (run.periodStart !== periodStart || run.periodEnd !== periodEnd) {
        problems.push({ line, field: 'periodStart', message: `pay run ${payRunId} has the period ${run.periodStart} to ${run.periodEnd} on line ${run.firstLine}` });
      } else if (paymentDate && run.paymentDate && run.paymentDate !== paymentDate) {
        problems.push({ line, field: 'paymentDate', message: `pay run ${payRunId} has the payment date ${run.paymentDate} on line ${run.firstLine}` });
      } else if (paymentDate && !run.paymentDate) run.paymentDate = paymentDate;
    }

    if (kind === 'pay_lines') {
      const payCode = need('payCode');
      tooLong('payCode', payCode, 100);
      const payCodeName = cell('payCodeName') || null;
      if (payCodeName) tooLong('payCodeName', payCodeName, 200);
      const description = cell('description') || null;
      if (description) tooLong('description', description, 200);
      const rawAmount = need('amount');
      const amount = rawAmount ? parseMoney(rawAmount) : null;
      if (rawAmount && amount === null) problems.push({ line, field: 'amount', message: `"${rawAmount}" is not an amount with at most 2 decimal places` });
      const quantity = (f) => {
        const v = cell(f);
        if (!v) return null;
        const q = parseQuantity(v);
        if (q === null) problems.push({ line, field: f, message: `"${v}" is not a number with at most 4 decimal places` });
        return q;
      };
      rows.push({ line, payRunId, employeeId, employeeName, payCode, payCodeName, description, units: quantity('units'), rate: quantity('rate'), amount });
      return;
    }

    // timesheets
    const shiftDate = date('date');
    const rawStart = need('start');
    const rawEnd = need('end');
    const s = rawStart ? parseDateTime(rawStart, shiftDate) : null;
    if (rawStart && !s) problems.push({ line, field: 'start', message: used.date ? `"${rawStart}" is not a time (HH:MM) or a date and time` : `"${rawStart}" is not a date and time (e.g. 2026-08-03 09:00); map a date column to give times alone` });
    const e = rawEnd && s ? parseDateTime(rawEnd, s.date) : null;
    if (rawEnd && s && !e) problems.push({ line, field: 'end', message: `"${rawEnd}" is not a time (HH:MM) or a date and time` });
    if (!s || !e) return;
    const start = local(s.date, s.time);
    let end = local(e.date, e.time);
    if (e.timeOnly && end <= start) end = local(addDays(s.date, 1), e.time); // past midnight
    if (end <= start) {
      problems.push({ line, field: 'end', message: 'is not after the start' });
      return;
    }
    if (Date.parse(`${end}:00Z`) - Date.parse(`${start}:00Z`) > 86400000) {
      problems.push({ line, field: 'end', message: 'is more than 24 hours after the start' });
      return;
    }
    if (periodStart && periodEnd && (s.date < periodStart || s.date > periodEnd)) {
      problems.push({ line, field: 'start', message: `${s.date} is outside the pay period ${periodStart} to ${periodEnd}` });
    }
    const breaks = parseBreaks(cell('breaks'), start, end, problems, line);
    rows.push({ line, payRunId, employeeId, employeeName, start, end, breaks });
  });

  // Overlapping shifts of one employee in one pay run cannot both have been worked.
  if (kind === 'timesheets') {
    const groups = new Map();
    for (const r of rows) {
      const key = `${r.payRunId}\u0000${r.employeeId}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    for (const list of groups.values()) {
      list.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
      for (let i = 1; i < list.length; i++) {
        if (list[i].start < list[i - 1].end) problems.push({ line: list[i].line, field: 'start', message: `overlaps the shift on line ${list[i - 1].line} for employee ${list[i].employeeId}` });
      }
    }
  }

  return { kind, headers, mapping: used, payRuns: [...payRuns.values()].map(({ firstLine: _f, ...r }) => r), rows, problems };
}
