/**
 * Bulk employee import (Milestone 011, ADR-0026).
 *
 * A CSV with a header row; one employee per row, optionally with an
 * employment. All or nothing: every row is checked first (field rules,
 * duplicates within the file and against existing records, workplace
 * names), and nothing is written unless every row passes. A dry run returns
 * the same check without writing.
 */
import { ValidationError } from '#platform/errors.js';
import { CsvError, parseCsvRecords } from '#platform/csv.js';
import { validate } from '#platform/validation.js';
import { EMPLOYMENT_TYPES, ENGAGEMENTS } from './service.js';

export const IMPORT_COLUMNS = Object.freeze([
  'employeeNumber', 'givenName', 'familyName', 'preferredName', 'contactEmail',
  'positionTitle', 'employmentType', 'engagement', 'startDate', 'endDate', 'workplace',
]);
export const IMPORT_MAX_ROWS = 1000;

const EMPLOYEE = {
  employeeNumber: { type: 'string', nullable: true, max: 50 },
  givenName: { type: 'string', required: true, max: 100 },
  familyName: { type: 'string', required: true, max: 100 },
  preferredName: { type: 'string', nullable: true, max: 100 },
  contactEmail: { type: 'email', nullable: true },
};
const EMPLOYMENT = {
  positionTitle: { type: 'string', nullable: true, max: 200 },
  employmentType: { type: 'enum', values: EMPLOYMENT_TYPES, required: true },
  engagement: { type: 'enum', values: ENGAGEMENTS },
  startDate: { type: 'date', required: true },
  endDate: { type: 'date', nullable: true },
};
const EMPLOYMENT_FIELDS = ['positionTitle', 'employmentType', 'engagement', 'startDate', 'endDate', 'workplace'];

/** Blank cells mean "not given"; surrounding spaces are trimmed. */
function pick(record, keys) {
  const out = {};
  for (const k of keys) {
    const v = record[k]?.trim();
    if (v) out[k] = v;
  }
  return out;
}

function check(input, shape, line, problems) {
  try {
    return validate(input, shape);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    for (const p of err.details ?? []) problems.push({ line, field: p.field, message: p.message });
    return null;
  }
}

/**
 * @param {string} csv
 * @param {{ existingNumbers: Set<string>, workplaces: Map<string, string> }} known
 *   existingNumbers: employee numbers already in the organisation;
 *   workplaces: active workplace name (lower case) → id.
 * @returns {{ rows: { line: number, employee: object, employment: object|null }[], problems: { line: number, field: string|null, message: string }[] }}
 */
export function planImport(csv, { existingNumbers, workplaces }) {
  let records;
  try {
    records = parseCsvRecords(csv, { columns: IMPORT_COLUMNS, maxRows: IMPORT_MAX_ROWS });
  } catch (err) {
    if (err instanceof CsvError) return { rows: [], problems: [{ line: err.line, field: null, message: err.message.replace(/ \(line \d+\)$/, '') }] };
    throw err;
  }
  const problems = [];
  if (records.length === 0) problems.push({ line: 1, field: null, message: 'the file has a header row but no employees' });
  const seen = new Map();
  const rows = records.map((record, i) => {
    const line = i + 2;
    const employee = check(pick(record, Object.keys(EMPLOYEE)), EMPLOYEE, line, problems);
    if (employee?.contactEmail) employee.contactEmail = employee.contactEmail.toLowerCase();
    const number = employee?.employeeNumber;
    if (number) {
      if (existingNumbers.has(number)) problems.push({ line, field: 'employeeNumber', message: `${number} already belongs to an employee` });
      else if (seen.has(number)) problems.push({ line, field: 'employeeNumber', message: `${number} is also on line ${seen.get(number)}` });
      else seen.set(number, line);
    }
    const given = pick(record, EMPLOYMENT_FIELDS);
    let employment = null;
    if (Object.keys(given).length) {
      const { workplace, ...fields } = given;
      employment = check(fields, EMPLOYMENT, line, problems);
      if (employment?.endDate && employment.endDate < employment.startDate) problems.push({ line, field: 'endDate', message: 'must not be before startDate' });
      if (workplace) {
        const id = workplaces.get(workplace.toLowerCase());
        if (!id) problems.push({ line, field: 'workplace', message: `no active workplace is named "${workplace}"` });
        else if (employment) employment.workplaceId = id;
      }
    }
    return { line, employee, employment };
  });
  return { rows, problems };
}
