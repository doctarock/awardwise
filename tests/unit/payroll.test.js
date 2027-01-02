/**
 * Payroll import planning and capability discovery (Milestone 013, ADR-0028).
 * All data is SYNTHETIC (tests/fixtures/payroll).
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { defaultMapping, parseDate, parseMoney, planPayrollImport } from '#payroll/csv-import.js';
import { CAPABILITIES, catalogue, connectorFor, discoverCapabilities } from '#payroll/connectors.js';
import { startFixtureServer } from '../helpers/fixture-server.js';

const fixture = (name) => readFileSync(new URL(`../fixtures/payroll/${name}`, import.meta.url), 'utf8');
const EXPORT_MAPPING = {
  employeeId: 'Emp No', employeeName: 'Full Name', periodStart: 'Pay Period Start', periodEnd: 'Pay Period End', paymentDate: 'Date Paid',
  payCode: 'Earnings Code', payCodeName: 'Earnings Name', units: 'Hours', rate: 'Rate', amount: 'Total',
};
const messages = (plan) => plan.problems.map((p) => `${p.line}:${p.field}:${p.message}`);

describe('values', () => {
  test('dates are ISO or Australian day/month/year, never guessed', () => {
    assert.equal(parseDate('2026-08-03'), '2026-08-03');
    assert.equal(parseDate('3/08/2026'), '2026-08-03');
    assert.equal(parseDate('03/08/2026'), '2026-08-03');
    assert.equal(parseDate('31/02/2026'), null, 'not a real date');
    assert.equal(parseDate('08/31/2026'), null, 'month/day order is not accepted');
    assert.equal(parseDate('3/8/26'), null, 'two-digit years are not accepted');
  });

  test('money keeps at most two decimal places; $ and thousands separators are allowed', () => {
    assert.equal(parseMoney('$1,234.50'), '1234.50');
    assert.equal(parseMoney('-$5.00'), '-5.00');
    assert.equal(parseMoney('0.00'), '0.00');
    assert.equal(parseMoney('12.345'), null, 'never rounded');
    assert.equal(parseMoney('12,34'), null);
    assert.equal(parseMoney('abc'), null);
  });
});

describe('pay lines', () => {
  test('canonical headers need no mapping; pay runs come from the payRunId column', () => {
    const plan = planPayrollImport(fixture('pay-lines-canonical.csv'), { kind: 'pay_lines' });
    assert.deepEqual(plan.problems, []);
    assert.deepEqual(plan.payRuns, [{ externalId: 'PR-2026-32', periodStart: '2026-08-03', periodEnd: '2026-08-09', paymentDate: '2026-08-12' }]);
    assert.equal(plan.rows.length, 4);
    assert.deepEqual(plan.rows[0], { line: 2, payRunId: 'PR-2026-32', employeeId: 'E100', employeeName: 'SYNTHETIC Alex', payCode: 'ORD', payCodeName: 'Ordinary hours', description: 'Ordinary hours', units: '30.0000', rate: '25.0000', amount: '750.00' });
    assert.equal(plan.rows[2].units, null, 'a blank cell is not given');
  });

  test('an export with its own headers is read through a mapping; extra columns are ignored', () => {
    const plan = planPayrollImport(fixture('pay-lines-export.csv'), { kind: 'pay_lines', mapping: EXPORT_MAPPING });
    assert.deepEqual(plan.problems, []);
    assert.deepEqual(plan.payRuns, [{ externalId: 'period:2026-08-03..2026-08-09', periodStart: '2026-08-03', periodEnd: '2026-08-09', paymentDate: '2026-08-12' }]);
    assert.deepEqual(plan.rows.map((r) => r.amount), ['750.00', '10.00', '-5.00', '1000.00']);
    assert.equal(plan.rows[3].employeeName, 'SYNTHETIC Lee, Jr');
    assert.equal(plan.rows[3].units, '1000');
  });

  test('without a mapping an export reports what is missing, by field', () => {
    const plan = planPayrollImport(fixture('pay-lines-export.csv'), { kind: 'pay_lines' });
    assert.equal(plan.rows.length, 0);
    const fields = plan.problems.map((p) => p.field);
    for (const f of ['employeeId', 'payCode', 'amount', 'period']) assert.ok(fields.includes(f), f);
  });

  test('a mapping naming a column that is not in the file, or an unknown field, is a problem', () => {
    const plan = planPayrollImport(fixture('pay-lines-export.csv'), { kind: 'pay_lines', mapping: { ...EXPORT_MAPPING, amount: 'Gross', colour: 'Cost Centre' } });
    assert.ok(messages(plan).some((m) => m.includes('amount') && m.includes('"Gross"')));
    assert.ok(messages(plan).some((m) => m.startsWith('1:colour:')));
  });

  test('the period can be given with the import instead of columns, but not both', () => {
    const csv = 'Emp,Code,Amount\r\nE1,ORD,100.00\r\n';
    const mapping = { employeeId: 'Emp', payCode: 'Code', amount: 'Amount' };
    const plan = planPayrollImport(csv, { kind: 'pay_lines', mapping, period: { start: '01/08/2026', end: '14/08/2026', paymentDate: '2026-08-15' } });
    assert.deepEqual(plan.problems, []);
    assert.deepEqual(plan.payRuns, [{ externalId: 'period:2026-08-01..2026-08-14', periodStart: '2026-08-01', periodEnd: '2026-08-14', paymentDate: '2026-08-15' }]);
    const both = planPayrollImport(fixture('pay-lines-canonical.csv'), { kind: 'pay_lines', period: { start: '2026-08-03', end: '2026-08-09' } });
    assert.ok(both.problems.some((p) => p.field === 'period'));
  });

  test('row problems are reported by line and field; amounts are never rounded', () => {
    const csv = [
      'employeeId,payCode,amount,periodStart,periodEnd,payRunId',
      'E1,ORD,100.005,2026-08-03,2026-08-09,R1',
      ',ORD,1.00,2026-08-03,2026-08-09,R1',
      'E1,,1.00,2026-08-03,2026-08-16,R1',
      'E1,ORD,1.00,2026-08-09,2026-08-03,R2',
      'E1,ORD',
    ].join('\n');
    const m = messages(planPayrollImport(csv, { kind: 'pay_lines' }));
    assert.ok(m.some((x) => x.startsWith('2:amount:') && x.includes('100.005')));
    assert.ok(m.some((x) => x.startsWith('3:employeeId:is empty')));
    assert.ok(m.some((x) => x.startsWith('4:payCode:is empty')));
    assert.ok(m.some((x) => x.startsWith('4:periodStart:pay run R1 has the period 2026-08-03 to 2026-08-09 on line 2')));
    assert.ok(m.some((x) => x.startsWith('5:periodEnd:is before')));
    assert.ok(m.some((x) => x.startsWith('6:null:expected 6 fields')));
  });

  test('malformed CSV, an empty file and too many rows are refused', () => {
    assert.match(planPayrollImport('a,"b\n', { kind: 'pay_lines' }).problems[0].message, /quoted field is not closed/);
    assert.match(planPayrollImport('', { kind: 'pay_lines' }).problems[0].message, /empty/);
    const header = 'employeeId,payCode,amount\n';
    const many = header + 'E1,ORD,1.00\n'.repeat(20001);
    assert.match(planPayrollImport(many, { kind: 'pay_lines', period: { start: '2026-08-03', end: '2026-08-09' } }).problems[0].message, /more than 20000 rows/);
    assert.match(planPayrollImport('x,y\n', { kind: 'bonus' }).problems[0].message, /must be one of/);
  });
});

describe('timesheets', () => {
  test('date and time in one column; break times; a shift past midnight', () => {
    const plan = planPayrollImport(fixture('timesheets-canonical.csv'), { kind: 'timesheets' });
    assert.deepEqual(plan.problems, []);
    assert.deepEqual(plan.rows.map((r) => [r.employeeId, r.start, r.end, r.breaks]), [
      ['E100', '2026-08-03T09:00', '2026-08-03T17:30', [{ start: '2026-08-03T12:30', end: '2026-08-03T13:00' }]],
      ['E100', '2026-08-08T10:00', '2026-08-08T16:30', []],
      ['E200', '2026-08-07T18:00', '2026-08-08T02:00', [{ start: '2026-08-07T22:00', end: '2026-08-07T22:30' }, { start: '2026-08-08T00:30', end: '2026-08-08T00:45' }]],
    ]);
  });

  test('separate date and time columns through a mapping give the same shifts', () => {
    const canonical = planPayrollImport(fixture('timesheets-canonical.csv'), { kind: 'timesheets' });
    const plan = planPayrollImport(fixture('timesheets-export.csv'), {
      kind: 'timesheets', mapping: { employeeId: 'Emp No', date: 'Shift Date', start: 'In', end: 'Out', breaks: 'Unpaid Breaks' },
      period: { start: '2026-08-03', end: '2026-08-09' },
    });
    assert.deepEqual(plan.problems, []);
    assert.deepEqual(plan.rows.map((r) => [r.start, r.end, r.breaks]), canonical.rows.map((r) => [r.start, r.end, r.breaks]));
  });

  test('breaks are times within the shift, never minutes; shifts outside the period or overlapping are problems', () => {
    const csv = [
      'employeeId,start,end,breaks',
      'E1,2026-08-03 09:00,2026-08-03 17:00,30',
      'E1,2026-08-04 09:00,2026-08-04 17:00,18:00-18:30',
      'E1,2026-08-12 09:00,2026-08-12 17:00,',
      'E1,2026-08-05 09:00,2026-08-05 17:00,',
      'E1,2026-08-05 16:00,2026-08-05 20:00,',
      'E1,2026-08-06 09:00,2026-08-07 10:00,',
      'E1,9:00,17:00,',
    ].join('\n');
    const m = messages(planPayrollImport(csv, { kind: 'timesheets', period: { start: '2026-08-03', end: '2026-08-09' } }));
    assert.ok(m.some((x) => x.startsWith('2:breaks:"30" is not a break time range')));
    assert.ok(m.some((x) => x.startsWith('3:breaks:the break 18:00-18:30 is not within the shift')));
    assert.ok(m.some((x) => x.startsWith('4:start:2026-08-12 is outside the pay period')));
    assert.ok(m.some((x) => x.startsWith('6:start:overlaps the shift on line 5')));
    assert.ok(m.some((x) => x.startsWith('7:end:is more than 24 hours')));
    assert.ok(m.some((x) => x.startsWith('8:start:') && x.includes('map a date column')));
  });
});

describe('connectors and capability discovery', () => {
  test('the catalogue lists every connector and provider, all read-only, and only those built can be used', () => {
    const list = catalogue();
    assert.deepEqual(list.map((c) => [c.provider, c.availability]), [['csv', 'available'], ['employment_hero', 'not_built'], ['xero', 'not_built'], ['myob', 'not_built'], ['deputy', 'not_built']]);
    for (const c of list) {
      assert.equal(c.readOnly, true);
      assert.deepEqual(c.capabilities.map((x) => x.key), CAPABILITIES);
    }
    assert.equal(connectorFor('xero'), null, 'no provider is offered before it is built and verified');
  });

  test('the CSV connector discovers uploads of pay runs, pay lines and timesheets, and says what it does not read', async () => {
    const { capabilities, error } = await discoverCapabilities(connectorFor('csv'));
    assert.equal(error, null);
    assert.deepEqual(Object.keys(capabilities), CAPABILITIES);
    for (const k of ['pay_runs', 'pay_lines', 'timesheets']) assert.deepEqual([capabilities[k].available, capabilities[k].how], [true, 'upload'], k);
    for (const k of ['employees', 'pay_codes']) {
      assert.equal(capabilities[k].available, false, k);
      assert.ok(capabilities[k].detail.length > 0, `${k} explains itself`);
    }
  });

  // An API connector probed over HTTP (a local stand-in; nothing touches the network).
  const probe = (server) => ({
    provider: 'stand_in', declares: { pay_runs: 'api', pay_lines: 'api', timesheets: 'api' },
    async discover({ fetchImpl = fetch } = {}) {
      const out = {};
      for (const [cap, path] of [['pay_runs', '/payruns'], ['pay_lines', '/earnings'], ['timesheets', '/timesheets'], ['employees', '/employees']]) {
        const res = await fetchImpl(server.url(path));
        out[cap] = { available: res.ok, detail: res.ok ? 'readable' : `HTTP ${res.status}` };
      }
      return out;
    },
  });

  test('discovery reports what the source allows; an undeclared capability is never claimed', async () => {
    const server = await startFixtureServer();
    try {
      server.serve('/payruns', { body: '[]', type: 'application/json' });
      server.serve('/earnings', { body: '[]', type: 'application/json' });
      server.serve('/timesheets', { body: 'forbidden', status: 403 });
      server.serve('/employees', { body: '[]', type: 'application/json' });
      const { capabilities, error } = await discoverCapabilities(probe(server));
      assert.equal(error, null);
      assert.deepEqual([capabilities.pay_runs.available, capabilities.pay_lines.available], [true, true]);
      assert.deepEqual(capabilities.timesheets, { available: false, how: 'api', detail: 'HTTP 403' });
      assert.equal(capabilities.employees.available, false, 'readable, but the connector does not declare it');
      assert.equal(server.requests.every((r) => r.method === 'GET'), true, 'discovery only reads');
    } finally {
      await server.close();
    }
  });

  test('a failed discovery claims nothing and says why', async () => {
    const broken = { provider: 'stand_in', declares: { pay_runs: 'api' }, async discover() { throw new Error('connection refused'); } };
    const { capabilities, error } = await discoverCapabilities(broken);
    assert.match(error, /connection refused/);
    assert.ok(Object.values(capabilities).every((c) => c.available === false));
    assert.match(capabilities.pay_runs.detail, /connection refused/);
  });
});

test('defaultMapping matches canonical headers case-insensitively', () => {
  assert.deepEqual(defaultMapping('pay_lines', ['EmployeeID', 'PAYCODE', 'Amount', 'Other']), { employeeId: 'EmployeeID', payCode: 'PAYCODE', amount: 'Amount' });
});
