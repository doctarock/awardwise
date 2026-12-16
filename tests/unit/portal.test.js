/**
 * Milestone 011 (ADR-0026): CSV reading and writing, and the bulk employee
 * import plan. Pure; all data SYNTHETIC.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { CsvError, csvField, parseCsv, parseCsvRecords, toCsv } from '#platform/csv.js';
import { planImport } from '#workforce/import.js';

describe('parseCsv', () => {
  test('quoted fields keep commas, quotes and line breaks; CRLF and LF both end rows', () => {
    assert.deepEqual(parseCsv('a,b,c\r\n"x, y","say ""hi""","two\nlines"\n1,,3'), [['a', 'b', 'c'], ['x, y', 'say "hi"', 'two\nlines'], ['1', '', '3']]);
  });
  test('a BOM, blank lines and a missing final newline are fine', () => {
    assert.deepEqual(parseCsv('﻿a,b\n\n1,2\n'), [['a', 'b'], ['1', '2']]);
    assert.deepEqual(parseCsv('a'), [['a']]);
  });
  test('malformed quoting is an error with the line, never guessed', () => {
    assert.throws(() => parseCsv('a,b\n"open,1'), (e) => e instanceof CsvError && e.line === 2);
    assert.throws(() => parseCsv('a,b"c'), /quote inside an unquoted field/);
    assert.throws(() => parseCsv('"a"b,c'), /after a closing quote/);
  });
  test('a row limit stops early', () => {
    assert.throws(() => parseCsv('a\nb\nc', { maxRows: 2 }), /more than 2 rows/);
  });
});

describe('parseCsvRecords', () => {
  const columns = ['givenName', 'familyName'];
  test('headers match case-insensitively and map to canonical names', () => {
    assert.deepEqual(parseCsvRecords('GIVENNAME, familyname\nSam,Example', { columns }), [{ givenName: 'Sam', familyName: 'Example' }]);
  });
  test('unknown and duplicate headers, and ragged rows, are refused', () => {
    assert.throws(() => parseCsvRecords('givenName,salary\nA,1', { columns }), /unknown column\(s\): salary/);
    assert.throws(() => parseCsvRecords('givenName,GivenName\nA,B', { columns }), /duplicate column/);
    assert.throws(() => parseCsvRecords('givenName,familyName\nA', { columns }), (e) => /expected 2 fields, found 1/.test(e.message) && e.line === 2);
  });
});

describe('writing CSV', () => {
  test('fields are quoted when needed and nulls are empty', () => {
    assert.equal(toCsv(['a', 'b'], [['x,y', null], ['say "hi"', 3]]), 'a,b\r\n"x,y",\r\n"say ""hi""",3\r\n');
  });
  test('formula-looking text is neutralised; plain negative numbers are not', () => {
    for (const bad of ['=1+1', '+SUM(A1)', '-2+3', '@cmd', '\tx', '=HYPERLINK("http://x")']) assert.ok(csvField(bad).replace(/^"/, '').startsWith("'"), bad);
    assert.equal(csvField('-5.00'), '-5.00');
    assert.equal(csvField('-12'), '-12');
  });
});

describe('planImport', () => {
  const known = { existingNumbers: new Set(['E1']), workplaces: new Map([['head office', 'wp-1']]) };
  const header = 'employeeNumber,givenName,familyName,contactEmail,employmentType,startDate,endDate,workplace';

  test('valid rows become employees with optional employments; blank cells are not given', () => {
    const { rows, problems } = planImport(`${header}\nE2,Sam,Example,SAM@Example.test,casual,2026-07-01,,Head Office\nE3,Alex,Sample,,,,,`, known);
    assert.deepEqual(problems, []);
    assert.deepEqual(rows[0], { line: 2, employee: { employeeNumber: 'E2', givenName: 'Sam', familyName: 'Example', contactEmail: 'sam@example.test' }, employment: { employmentType: 'casual', startDate: '2026-07-01', workplaceId: 'wp-1' } });
    assert.deepEqual(rows[1], { line: 3, employee: { employeeNumber: 'E3', givenName: 'Alex', familyName: 'Sample' }, employment: null });
  });

  test('every problem is reported with its line: fields, duplicates, workplaces, dates', () => {
    const csv = [header,
      'E1,Old,Number,,,,,',
      'E4,,Missing,not-an-email,,,,',
      'E5,Dup,One,,part_time,2026-07-01,,',
      'E5,Dup,Two,,weekly,2026-02-30,,',
      'E6,End,Before,,full_time,2026-07-01,2026-06-01,Nowhere',
      'E7,No,Type,,,2026-07-01,,'].join('\n');
    const { problems } = planImport(csv, known);
    const at = (line) => problems.filter((p) => p.line === line).map((p) => `${p.field}: ${p.message}`);
    assert.deepEqual(at(2), ['employeeNumber: E1 already belongs to an employee']);
    assert.deepEqual(at(3), ['givenName: is required', 'contactEmail: must be a valid email address']);
    assert.deepEqual(at(4), []);
    assert.deepEqual(at(5).sort(), ['employeeNumber: E5 is also on line 4', 'employmentType: must be one of: full_time, part_time, casual', 'startDate: must be a valid date (YYYY-MM-DD)'].sort());
    assert.deepEqual(at(6).sort(), ['endDate: must not be before startDate', 'workplace: no active workplace is named "Nowhere"'].sort());
    assert.deepEqual(at(7), ['employmentType: is required']);
  });

  test('file-level problems: bad headers, header only, too many rows', () => {
    assert.match(planImport('givenName,salary\nA,1', known).problems[0].message, /unknown column/);
    assert.match(planImport(header, known).problems[0].message, /no employees/);
    const many = [header, ...Array.from({ length: 1001 }, (_, i) => `,G${i},F${i},,,,,`)].join('\n');
    assert.match(planImport(many, known).problems[0].message, /more than 1000 rows after the header/);
  });
});
