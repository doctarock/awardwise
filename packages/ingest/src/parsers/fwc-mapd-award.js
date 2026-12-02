/**
 * Parser for an FWC MAPD award bundle (`awardwise.mapd-award-bundle/1`, made by
 * the `fwc_mapd_award` connector): one award's six MAPD operations, each a
 * paged document whose page bodies are the API's exact bytes. ADR-0015.
 *
 * Output: a draft version of the award built from the LATEST published year
 * in the bundle. Every rule below rests on verified facts recorded in
 * integrations/fair-work-commission/README.md. Nothing is guessed: a value
 * this parser does not recognise fails the parse with a problem naming it.
 *
 *   instrument      modern_award, code and name from the award row of that year.
 *   version start   the most common pay-rate `operative_from` of that year
 *                   (ties: the later date). Rows starting earlier are
 *                   carry-overs and apply from the version start; rows starting
 *                   later keep their own date (phased changes).
 *   clauses         one per MAPD clause_fixed_id, text not captured (MAPD has no
 *                   clause text); keyed by its clause number when that number is
 *                   usable and unambiguous, otherwise `fwc-clause-<id>`.
 *   classifications one per classification_fixed_id (`fwc-<id>`).
 *   minimum rates   base rate and calculated rate of each pay-rate row, as
 *                   separate components; a row without rates gives none.
 *   allowances      the dollar `allowance_amount`. A payment frequency that is
 *                   exactly one of the structured bases maps to it; any other
 *                   wording gives the basis `as_stated` with the wording kept.
 *   penalties       percentage_of_rate = `rate` (verified: penalty_calculated_value
 *                   = base rate x rate / 100 for every sampled base rate).
 *   codes           employee_rate_type_code, is_all_purpose and the FWC ids are
 *                   recorded as data (conditions / externalIds), never interpreted.
 *
 * Numbers are read as the exact text the API sent (JSON.parse source access),
 * so no amount passes through floating point.
 */
import { isValidDate } from '#platform/validation.js';
import { BUNDLE_FORMAT, MAPD_AWARD_PARTS, PAGED_FORMAT } from '../connectors.js';
import { ParseError } from './errors.js';

const CLAUSE_KEY = /^[A-Za-z0-9][A-Za-z0-9.()_-]{0,63}$/;
/**
 * A decimal with at most 4 places, as the knowledgebase stores it. Extra
 * places are accepted only when they are all zeros (MAPD writes some
 * percentages as "330.0000000000"): dropping them is exact, not rounding.
 * Returns the exact text with at most 4 places, or null.
 */
function exact4(text, intDigits) {
  const m = new RegExp(`^(\\d{1,${intDigits}})(?:\\.(\\d+))?$`).exec(String(text));
  if (!m) return null;
  const frac = m[2] ?? '';
  if (frac.length > 4 && /[^0]/.test(frac.slice(4))) return null;
  const kept = frac.slice(0, 4);
  return kept ? `${m[1]}.${kept}` : m[1];
}

/** Rate types seen in MAPD pay rates (verified values only). */
const RATE_TYPES = Object.freeze({ Weekly: 'per_week', Hourly: 'per_hour' });

/** Payment frequencies that are exactly a structured basis. Anything else is `as_stated`. */
const FREQUENCIES = Object.freeze({
  'per hour': 'per_hour',
  'per week': 'per_week',
  'per day': 'per_day',
  'per shift': 'per_shift',
  'per occasion': 'per_occasion',
  'per km': 'per_km',
  'per year': 'per_year',
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clean = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : v);

/** JSON.parse that keeps every number as the exact source text. */
function parseExact(text) {
  return JSON.parse(text, (key, value, context) => (typeof value === 'number' ? context.source : value));
}

export const fwcMapdAward = Object.freeze({
  name: 'fwc_mapd_award',
  version: '1.1.0',
  description: `FWC MAPD award bundle (${BUNDLE_FORMAT}): latest published year as a draft version.`,
  mediaTypes: ['application/json'],

  parse(buffer) {
    let doc;
    try {
      doc = parseExact(buffer.toString('utf8'));
    } catch {
      throw new ParseError('The document is not valid JSON.');
    }
    if (!isObject(doc) || doc.format !== BUNDLE_FORMAT || !Array.isArray(doc.parts)) {
      throw new ParseError(`The document is not an FWC MAPD award bundle (${BUNDLE_FORMAT}).`, [{ field: 'format', message: `must be "${BUNDLE_FORMAT}"` }]);
    }

    const problems = [];
    const fail = (field, message) => {
      if (problems.length < 200) problems.push({ field, message });
      return null;
    };

    // ---- rows per part
    const rows = {};
    for (const [i, part] of doc.parts.entries()) {
      const name = part?.name;
      if (!MAPD_AWARD_PARTS.includes(name)) { fail(`parts[${i}].name`, 'is not a known MAPD operation'); continue; }
      if (rows[name]) { fail(`parts[${i}].name`, `duplicate part ${name}`); continue; }
      const d = part.document;
      if (!isObject(d) || d.format !== PAGED_FORMAT || !Array.isArray(d.pages)) { fail(`parts[${i}].document`, `must be a ${PAGED_FORMAT} document`); continue; }
      rows[name] = d.pages.flatMap((p, j) => (Array.isArray(p?.body?.results) ? p.body.results : (fail(`${name}.pages[${j}]`, 'has no results array'), [])));
    }
    for (const name of MAPD_AWARD_PARTS) if (!rows[name]) fail('parts', `the ${name} part is missing`);
    if (problems.length) throw new ParseError('The bundle is incomplete.', problems);

    // ---- the award and the year
    const codes = new Set(rows.award.map((r) => r.code));
    if (codes.size !== 1) throw new ParseError('The award part must describe exactly one award.', [{ field: 'award', message: `codes found: ${[...codes].join(', ') || 'none'}` }]);
    const years = rows.award.map((r) => Number(r.published_year));
    if (!years.every(Number.isInteger)) throw new ParseError('An award row has no valid published_year.');
    const year = Math.max(...years);
    const awardRow = rows.award.find((r) => Number(r.published_year) === year);
    const code = clean(awardRow.code);
    const title = clean(awardRow.name);

    const ofYear = (name) => rows[name].filter((r) => Number(r.published_year) === year);
    const classRows = ofYear('classifications');
    const payRows = ofYear('pay-rates');
    const wageRows = ofYear('wage-allowances');
    const expenseRows = ofYear('expense-allowances');
    const penaltyRows = ofYear('penalties');
    if (payRows.length === 0) throw new ParseError(`The bundle has no pay rates for ${year}, its latest published year.`);

    // ---- version start: most common pay-rate operative_from (ties: later)
    const counts = new Map();
    for (const [i, r] of payRows.entries()) {
      if (!isValidDate(r.operative_from)) fail(`pay-rates[${i}].operative_from`, 'must be a date');
      else counts.set(r.operative_from, (counts.get(r.operative_from) ?? 0) + 1);
    }
    if (problems.length) throw new ParseError('The pay rates have invalid dates.', problems);
    const effectiveFrom = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1))[0][0];

    const dates = (field, r) => {
      const from = r.operative_from;
      const to = r.operative_to ?? null;
      if (!isValidDate(from)) return fail(`${field}.operative_from`, 'must be a date'), {};
      if (to !== null && !isValidDate(to)) return fail(`${field}.operative_to`, 'must be a date or null'), {};
      if (to !== null && to <= effectiveFrom) return fail(`${field}.operative_to`, `ends before the version starts (${effectiveFrom})`), {};
      return { effectiveFrom: from > effectiveFrom ? from : null, effectiveTo: to };
    };

    // ---- clauses
    const clauseInfo = new Map(); // clause_fixed_id -> { numbers:Set, descriptions:[] }
    const noteClause = (field, r) => {
      const id = r.clause_fixed_id;
      if (id === null || id === undefined || !/^\d+$/.test(String(id))) return fail(`${field}.clause_fixed_id`, 'is required');
      const info = clauseInfo.get(String(id)) ?? { numbers: new Set(), descriptions: [] };
      if (r.clauses) info.numbers.add(clean(r.clauses));
      if (r.clause_description) info.descriptions.push(clean(r.clause_description));
      clauseInfo.set(String(id), info);
      return String(id);
    };
    classRows.forEach((r, i) => noteClause(`classifications[${i}]`, r));
    wageRows.forEach((r, i) => noteClause(`wage-allowances[${i}]`, r));
    expenseRows.forEach((r, i) => noteClause(`expense-allowances[${i}]`, r));
    penaltyRows.forEach((r, i) => noteClause(`penalties[${i}]`, r));
    const numberUse = new Map();
    for (const info of clauseInfo.values()) for (const n of info.numbers) numberUse.set(n, (numberUse.get(n) ?? 0) + 1);
    const clauseKeyOf = new Map();
    const clauses = [...clauseInfo.entries()].sort((a, b) => Number(a[0]) - Number(b[0])).map(([id, info]) => {
      const [number] = [...info.numbers].sort();
      const usable = info.numbers.size === 1 && CLAUSE_KEY.test(number) && numberUse.get(number) === 1;
      const key = usable ? number : `fwc-clause-${id}`;
      clauseKeyOf.set(id, key);
      const heading = [...new Set(info.descriptions)].sort()[0] ?? null;
      if (heading && heading.length > 500) fail(`clause ${id}`, 'description is longer than 500 characters');
      return {
        key,
        heading,
        textStatus: 'not_captured',
        sourceLocation: (number ? `clause ${[...info.numbers].sort().join(' / ')}` : `MAPD clause_fixed_id ${id}`).slice(0, 200),
      };
    });

    // ---- classifications
    const classByFixed = new Map();
    const classifications = classRows.map((r, i) => {
      const f = `classifications[${i}]`;
      const id = String(r.classification_fixed_id ?? '');
      if (!/^\d+$/.test(id)) return fail(`${f}.classification_fixed_id`, 'is required');
      if (classByFixed.has(id)) return fail(`${f}.classification_fixed_id`, `duplicate classification ${id} in ${year}`);
      const name = clean(r.classification);
      if (!name) return fail(`${f}.classification`, 'is required');
      if (name.length > 300) return fail(`${f}.classification`, 'is longer than 300 characters');
      const level = r.classification_level === null || r.classification_level === undefined ? null : Number(r.classification_level);
      if (level !== null && (!Number.isInteger(level) || level < 0)) return fail(`${f}.classification_level`, 'must be a whole number or null');
      const key = `fwc-${id}`;
      classByFixed.set(id, { key, name, clauseKey: clauseKeyOf.get(String(r.clause_fixed_id)) });
      return {
        key,
        title: name,
        stream: clean(r.parent_classification_name) || null,
        levelOrdinal: level,
        clauseKey: clauseKeyOf.get(String(r.clause_fixed_id)),
        externalIds: compact({
          fwc_classification_fixed_id: id,
          fwc_next_up_classification_fixed_id: r.next_up_classification_fixed_id,
          fwc_next_down_classification_fixed_id: r.next_down_classification_fixed_id,
          fwc_operative_from: r.operative_from,
        }),
      };
    }).filter(Boolean);

    // ---- minimum rates
    const payComponents = [];
    const classOfBaseRate = new Map();
    payRows.forEach((r, i) => {
      const f = `pay-rates[${i}]`;
      const cls = classByFixed.get(String(r.classification_fixed_id));
      if (!cls) return fail(`${f}.classification_fixed_id`, `refers to classification ${r.classification_fixed_id}, which is not in ${year}`);
      if (r.base_pay_rate_id) classOfBaseRate.set(String(r.base_pay_rate_id), cls.key);
      const when = dates(f, r);
      for (const [which, amount, type, rateId] of [
        ['base', r.base_rate, r.base_rate_type, r.base_pay_rate_id],
        ['calculated', r.calculated_rate, r.calculated_rate_type, r.calculated_pay_rate_id],
      ]) {
        if (amount === null || amount === undefined) continue;
        const basis = RATE_TYPES[clean(type)];
        if (!basis) { fail(`${f}.${which}_rate_type`, `"${type}" is not a recognised rate type`); continue; }
        const exactAmount = exact4(amount, 10);
        if (exactAmount === null) { fail(`${f}.${which}_rate`, `"${amount}" is not an amount with at most 4 (non-zero) decimal places`); continue; }
        payComponents.push({
          key: `fwc:pay-rate:${r.classification_fixed_id}:${which}`,
          kind: 'minimum_rate',
          name: `${cls.name} (${which} rate)`.slice(0, 300),
          classificationKey: cls.key,
          rateBasis: basis,
          amount: exactAmount,
          conditions: compact({ fwc_employee_rate_type_code: r.employee_rate_type_code, fwc_rate: which }),
          ...when,
          clauseKey: cls.clauseKey,
          externalIds: compact({ fwc_classification_fixed_id: String(r.classification_fixed_id), [`fwc_${which}_pay_rate_id`]: rateId, fwc_operative_from: r.operative_from }),
        });
      }
    });

    // ---- allowances
    const allowance = (kind, part, idField, extra) => (r, i) => {
      const f = `${part}[${i}]`;
      const id = r[idField];
      const name = clean(r.allowance);
      if (!name) return fail(`${f}.allowance`, 'is required');
      if (name.length > 300) return fail(`${f}.allowance`, 'is longer than 300 characters');
      if (r.allowance_amount === null || r.allowance_amount === undefined) return fail(`${f}.allowance_amount`, 'is missing');
      const exactAmount = exact4(r.allowance_amount, 10);
      if (exactAmount === null) return fail(`${f}.allowance_amount`, `"${r.allowance_amount}" is not an amount with at most 4 (non-zero) decimal places`);
      const frequency = clean(r.payment_frequency);
      if (!frequency) return fail(`${f}.payment_frequency`, 'is required');
      const basis = FREQUENCIES[frequency.toLowerCase()] ?? 'as_stated';
      const wording = [clean(r.parent_allowance), `Payment: ${frequency}`].filter(Boolean).join('\n');
      if (wording.length > 5000) return fail(`${f}`, 'conditions wording is longer than 5000 characters');
      payComponents.push({
        key: `fwc:${kind.replace('_', '-')}:${id}`,
        kind,
        name,
        rateBasis: basis,
        amount: exactAmount,
        conditions: compact({ fwc_is_all_purpose: r.is_all_purpose, ...extra(r) }),
        conditionsText: wording,
        ...dates(f, r),
        clauseKey: clauseKeyOf.get(String(r.clause_fixed_id)),
        externalIds: compact({ [`fwc_${idField}`]: id === null || id === undefined ? null : String(id), fwc_operative_from: r.operative_from }),
      });
      return null;
    };
    wageRows.forEach(allowance('wage_allowance', 'wage-allowances', 'wage_allowance_fixed_id', (r) => ({
      fwc_rate: r.rate, fwc_rate_unit: clean(r.rate_unit), fwc_base_pay_rate_id: r.base_pay_rate_id,
    })));
    expenseRows.forEach(allowance('expense_allowance', 'expense-allowances', 'expense_allowance_fixed_id', (r) => ({
      fwc_last_adjusted_year: r.last_adjusted_year, fwc_cpi_quarter_last_adjusted: clean(r.cpi_quarter_last_adjusted),
    })));

    // ---- penalties
    // A penalty_fixed_id is a penalty DEFINITION; MAPD gives one row per base
    // pay rate it applies to. A component is therefore one penalty on one base
    // rate. Rows identical in meaning (all but MAPD's version and modified
    // stamps) are one row; rows that share a key but differ are refused.
    const penaltyKey = (r) => `fwc:penalty:${r.penalty_fixed_id}:${String(r.base_pay_rate_id ?? 'none').toLowerCase()}`;
    const meaning = (r) => JSON.stringify({ ...r, version_number: undefined, last_modified_datetime: undefined });
    const seenPenalty = new Map();
    const distinctPenalties = [];
    penaltyRows.forEach((r, i) => {
      const k = `${penaltyKey(r)}@${r.operative_from}`;
      const earlier = seenPenalty.get(k);
      if (earlier === undefined) { seenPenalty.set(k, { index: i, meaning: meaning(r) }); distinctPenalties.push([r, i]); return; }
      if (earlier.meaning !== meaning(r)) fail(`penalties[${i}]`, `conflicts with penalties[${earlier.index}]: same penalty ${r.penalty_fixed_id}, base rate ${r.base_pay_rate_id} and date, different values`);
    });
    distinctPenalties.forEach(([r, i]) => {
      const f = `penalties[${i}]`;
      if (r.rate === null || r.rate === undefined) return fail(`${f}.rate`, 'is missing');
      const percentage = exact4(r.rate, 4);
      if (percentage === null) return fail(`${f}.rate`, `"${r.rate}" is not a percentage with at most 4 (non-zero) decimal places`);
      const description = clean(r.penalty_description);
      if (!description) return fail(`${f}.penalty_description`, 'is required');
      const name = [clean(r.clause_description), description].filter(Boolean).join(' — ');
      if (name.length > 300) return fail(`${f}`, 'clause and penalty description are longer than 300 characters');
      payComponents.push({
        key: penaltyKey(r),
        kind: 'penalty',
        name,
        classificationKey: r.base_pay_rate_id ? classOfBaseRate.get(String(r.base_pay_rate_id)) ?? null : null,
        rateBasis: 'percentage_of_rate',
        percentage,
        conditions: compact({
          fwc_employee_rate_type_code: r.employee_rate_type_code,
          fwc_classification_level: r.classification_level,
          fwc_base_pay_rate_id: r.base_pay_rate_id,
          fwc_calculated_value: r.penalty_calculated_value,
          fwc_calculated_includes_all_purpose: r.calculated_includes_all_purpose,
        }),
        ...dates(f, r),
        clauseKey: clauseKeyOf.get(String(r.clause_fixed_id)),
        externalIds: compact({ fwc_penalty_fixed_id: String(r.penalty_fixed_id), fwc_operative_from: r.operative_from }),
      });
      return null;
    });

    if (problems.length) throw new ParseError(`The ${year} data cannot be read without guessing.`, problems);

    return {
      declaredSynthetic: /^SYNTHETIC\b/.test(title ?? ''),
      instrument: { type: 'modern_award', code, title },
      version: {
        label: `FWC MAPD ${year}`,
        title: null,
        effectiveFrom,
        effectiveTo: null,
        commencementBasis: null,
        publishedOn: null,
        commencedOn: null,
      },
      content: { clauses, classifications, payComponents },
    };
  },
});

/** Drop null and undefined values (keeps false and 0). */
function compact(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== null && v !== undefined));
}
