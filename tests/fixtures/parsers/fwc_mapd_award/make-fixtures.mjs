/**
 * Generates the SYNTHETIC fwc_mapd_award parser fixtures:
 *
 *   node tests/fixtures/parsers/fwc_mapd_award/make-fixtures.mjs
 *
 * The layout copies the verified MAPD response shape (field names, _meta, _links,
 * paging) and the bundle format written by the fwc_mapd_award connector. Every
 * value is made up. N('1000.50') writes a raw JSON number with its exact text,
 * so the fixtures prove that amounts are read as sent.
 */
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const dir = new URL('./', import.meta.url);
const N = (text) => `@@${text}@@`;
const toJson = (v) => JSON.stringify(v).replace(/"@@([0-9.]+)@@"/g, '$1');

function paged(name, rows, limit = 2) {
  const pages = [];
  const count = Math.max(1, Math.ceil(rows.length / limit));
  for (let p = 1; p <= count; p += 1) {
    const url = `https://api.fwc.gov.au/api/v1/awards/SYN000001${name === 'award' ? '' : `/${name}`}?page=${p}&limit=${limit}`;
    const body = toJson({
      _meta: {
        current_page: p, page_count: count, limit, result_count: rows.length,
        first_row_on_page: (p - 1) * limit + 1, last_row_on_page: Math.min(p * limit, rows.length),
        has_more_results: p < count, has_previous_results: p > 1,
      },
      results: rows.slice((p - 1) * limit, p * limit),
      _links: [{ href: url, rel: 'first', method: 'GET' }],
    });
    const sha256 = createHash('sha256').update(body).digest('hex');
    pages.push(`{"url":${JSON.stringify(url)},"sha256":"${sha256}","body":\n${body}\n}`);
  }
  return `{"format":"awardwise.paged-api-response/1","pages":[\n${pages.join(',\n')}\n]}\n`;
}

function bundle(parts) {
  const body = Object.entries(parts).map(([name, rows]) => `{"name":${JSON.stringify(name)},"document":\n${paged(name, rows)}}`);
  return `{"format":"awardwise.mapd-award-bundle/1","parts":[\n${body.join(',\n')}\n]}\n`;
}

const common = (year, from = `${year}-07-01`) => ({ operative_from: from, operative_to: null, version_number: 3, last_modified_datetime: `${year}-06-23T02:39:42+00:00`, published_year: year });

const award = [2026, 2025].map((y) => ({ award_id: 9000 + y, award_fixed_id: 9001, code: 'SYN000001', name: 'SYNTHETIC Widget Industry Award 2020', award_operative_from: '2010-01-01', award_operative_to: null, ...common(y) }));

const classification = (y, id, level, name, parent, clause = { id: 501, n: 'A.1', d: 'Minimum rates' }) => ({
  classification_fixed_id: id, clause_fixed_id: clause.id, clauses: clause.n, clause_description: clause.d, parent_classification_name: parent,
  classification: name, classification_level: level, next_down_classification_fixed_id: null, next_up_classification_fixed_id: null, ...common(y),
});
const classifications = [
  classification(2026, 10, null, '(Adult employees engaged in one of the following classifications)', 'Group A'),
  classification(2026, 11, 1, 'SYNTHETIC Level 1', 'Group A'),
  classification(2026, 12, 2, 'SYNTHETIC Level 2  ', 'Group A'),
  classification(2026, 13, 1, 'SYNTHETIC Junior Level 1', null, { id: 502, n: 'A.1*_Formatted', d: 'Junior rates' }),
  classification(2025, 11, 1, 'SYNTHETIC Level 1', 'Group A'),
];

const payRate = (y, id, base, calc, code, name, level, parent = 'Group A') => ({
  classification_fixed_id: id, base_pay_rate_id: base ? `BR${id}${y}` : null, base_rate_type: base ? 'Weekly' : null, base_rate: base ? N(base) : null,
  calculated_pay_rate_id: calc ? `CR${id}${y}` : null, calculated_rate_type: calc ? 'Hourly' : null, calculated_rate: calc ? N(calc) : null,
  parent_classification_name: parent, classification: name, classification_level: level, employee_rate_type_code: code, ...common(y),
});
const payRates = [
  payRate(2026, 10, null, null, null, '(Adult employees engaged in one of the following classifications)', null),
  payRate(2026, 11, '1000.50', '26.33', 'AD', 'SYNTHETIC Level 1', 1),
  payRate(2026, 12, '1100.00', '28.9474', 'AD', 'SYNTHETIC Level 2', 2),
  payRate(2026, 13, '500.25', null, 'JN', 'SYNTHETIC Junior Level 1', 1, null),
  payRate(2025, 11, '950', '25', 'AD', 'SYNTHETIC Level 1', 1),
];

const wage = (id, name, amount, frequency, parent) => ({
  wage_allowance_fixed_id: id, clause_fixed_id: 601, clauses: 'B.1(a)', parent_allowance: parent, allowance: name, is_all_purpose: id === 1,
  rate: N('0.50'), rate_unit: 'Percent', base_pay_rate_id: 'BR112026', allowance_amount: N(amount), payment_frequency: frequency, ...common(2026),
});
const wageAllowances = [
  wage(1, 'SYNTHETIC Leading hand allowance', '30.10', 'per week', null),
  wage(2, 'SYNTHETIC Dust allowance', '1.05', 'per hour ', 'Where an employee works in a SYNTHETIC dusty place'),
  wage(3, 'SYNTHETIC First aid allowance', '5.00', 'per day or shift', null),
];

const expenseAllowances = [
  { expense_allowance_fixed_id: 1, clause_fixed_id: 602, clauses: 'B.2', parent_allowance: null, allowance: 'SYNTHETIC Tool allowance', is_all_purpose: false, allowance_amount: N('13.50'), payment_frequency: 'per week', last_adjusted_year: 2024, cpi_quarter_last_adjusted: 'March Quarter', ...common(2026, '2024-07-01') },
  { expense_allowance_fixed_id: 2, clause_fixed_id: 602, clauses: 'B.2', parent_allowance: null, allowance: 'SYNTHETIC Meal allowance', is_all_purpose: false, allowance_amount: N('20.10'), payment_frequency: 'for each meal', last_adjusted_year: 2025, cpi_quarter_last_adjusted: 'March Quarter', ...common(2026) },
];

const penalty = (id, desc, rate, level, code, base, calc, from) => ({
  penalty_fixed_id: id, clause_fixed_id: 701, clause_description: 'SYNTHETIC Full-time adult employees—penalty rates', classification_level: level,
  penalty_description: desc, rate: N(rate), employee_rate_type_code: code, penalty_calculated_value: calc ? N(calc) : null,
  calculated_includes_all_purpose: false, base_pay_rate_id: base, ...common(2026, from),
});
const penalties = [
  penalty(1, 'Saturday', '125', 1, 'AD', 'BR112026', '32.9125', '2026-07-01'),
  penalty(2, 'Sunday', '150', 1, 'AD', 'BR112026', '39.495', '2026-07-01'),
  penalty(3, 'Sunday', '175', 1, 'AD', 'BR112026', '46.0775', '2026-12-01'),
  penalty(4, 'Public holiday', '250', null, null, null, null, '2026-07-01'),
];

const parts = { award, classifications, 'pay-rates': payRates, 'wage-allowances': wageAllowances, 'expense-allowances': expenseAllowances, penalties };
const write = (name, text) => writeFileSync(new URL(`${name}.input.json`, dir), text);

write('synthetic-award-latest-year', bundle(parts));
write('unknown-rate-type', bundle({ ...parts, 'pay-rates': payRates.map((r) => (r.classification_fixed_id === 12 ? { ...r, base_rate_type: 'Fortnightly' } : r)) }));
const { penalties: _omit, ...withoutPenalties } = parts;
write('missing-part', bundle(withoutPenalties));
write('unknown-classification', bundle({ ...parts, 'pay-rates': [...payRates, payRate(2026, 99, '1.00', null, 'AD', 'SYNTHETIC orphan', 1)] }));
// MAPD writes some numbers with more places than the knowledgebase keeps: all-zero extra places are exact; anything else is refused.
write('trailing-zeros', bundle({ ...parts, penalties: penalties.map((r) => (r.penalty_fixed_id === 4 ? { ...r, rate: N('250.0000000000') } : r)), 'expense-allowances': expenseAllowances.map((r) => (r.expense_allowance_fixed_id === 2 ? { ...r, allowance_amount: N('20.100000') } : r)) }));
write('nonzero-extra-places', bundle({ ...parts, penalties: penalties.map((r) => (r.penalty_fixed_id === 4 ? { ...r, rate: N('250.00001') } : r)) }));
// One penalty definition on two base rates, a row repeated exactly (merged), and a repeated row with a different rate (refused).
const onLevel2 = { ...penalties[0], base_pay_rate_id: 'BR122026', classification_level: 2 };
write('penalty-per-base-rate', bundle({ ...parts, penalties: [...penalties, onLevel2, { ...penalties[1], version_number: 9 }] }));
write('conflicting-penalty-rows', bundle({ ...parts, penalties: [...penalties, { ...penalties[1], rate: N('151') }] }));
console.log('fixtures written');
