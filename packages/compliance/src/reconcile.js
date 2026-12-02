/**
 * Pay reconciliation and findings (Milestone 009, ADR-0020). Pure and
 * deterministic: the same inputs give the same findings, in the same order,
 * with the same words.
 *
 *   reconcile({ evaluation, payItems, classification, missing }) → { expected, paid, difference, comparisons, findings, overall }
 *
 * Five categories, decided by rule, never by a model:
 *   confirmed_discrepancy      the calculated minimum exceeds what was paid, on
 *                              complete inputs: a classification whose criteria
 *                              were all met, and pay itemised by category
 *   potential_discrepancy      the same shortfall, but an input is uncertain
 *                              (pay recorded only as a total, or a classification
 *                              confirmed although its criteria were not all met)
 *   missing_information        something needed is absent; nothing is calculated
 *                              from a guess
 *   unresolved_interpretation  the calculation needs a person's interpretation
 *                              (e.g. an `as_stated` allowance), or a category is
 *                              short while the total is not (whether one
 *                              payment can offset another is a legal question)
 *   no_discrepancy             paid at or above the calculated minimum
 *
 * Tolerance: each calculated line is rounded to the cent separately, so a
 * difference of up to one cent per calculated line is treated as rounding.
 *
 * Wording: findings never say "breach", "unlawful", "illegal", "violation" or
 * "wage theft"; a potential discrepancy never says "underpaid" or
 * "underpayment" (WORDING_FORBIDDEN, tested).
 */
import { add, compare, dec, fromInt, isNegative, mul, sub, sum, toFixed } from '#rules/decimal.js';

export const CATEGORIES = ['confirmed_discrepancy', 'potential_discrepancy', 'missing_information', 'unresolved_interpretation', 'no_discrepancy'];
export const PAY_CATEGORIES = ['ordinary', 'penalty', 'overtime', 'casual_loading', 'minimum_engagement', 'allowance', 'unitemised'];
export const WORDING_FORBIDDEN = Object.freeze({
  all: [/\bbreach/i, /\bunlawful/i, /\billegal/i, /\bviolat/i, /\bwage theft/i, /\bnon-?complian/i],
  potential_discrepancy: [/\bunderpaid\b/i, /\bunderpayment/i],
});
// Overall category: the most serious finding (the order a person should look at them).
const SEVERITY = ['confirmed_discrepancy', 'potential_discrepancy', 'unresolved_interpretation', 'missing_information', 'no_discrepancy'];

const money = (d) => `$${toFixed(d, 2)}`;
const label = { ordinary: 'ordinary hours', penalty: 'penalty rates', overtime: 'overtime', casual_loading: 'casual loading', minimum_engagement: 'minimum engagement top-ups', allowance: 'allowances' };

const REFUSAL_CATEGORY = {
  allowance_as_stated: 'unresolved_interpretation',
  allowance_basis_unsupported: 'unresolved_interpretation',
  ordinary_rate_ambiguous: 'unresolved_interpretation',
  component_wrong_kind: 'unresolved_interpretation',
  component_wrong_basis: 'unresolved_interpretation',
};

/** @param {{ evaluation: { result?: object, refusal?: { reason: string, message: string } }, payItems: Array<{ category, amount, description? }>,
 *            classification: { outcome: string|null, reason: string|null }, missing: string[] }} input */
export function reconcile({ evaluation, payItems, classification, missing }) {
  const findings = [];
  const finding = (category, code, title, detail, amount = null) => findings.push({ category, code, title, detail, amount });

  for (const m of missing) finding('missing_information', `missing_${m.code}`, 'Information needed', m.text);
  if (evaluation.refusal) {
    const category = REFUSAL_CATEGORY[evaluation.refusal.reason] ?? 'missing_information';
    finding(category, `calculation_${evaluation.refusal.reason}`,
      category === 'unresolved_interpretation' ? 'Needs interpretation' : 'Information needed',
      `The minimum could not be calculated without a guess: ${evaluation.refusal.message}`);
  }
  if (findings.length) return finish({ findings, expected: null, paid: paidTotal(payItems), comparisons: [] });

  const result = evaluation.result;
  const expectedByCategory = {};
  for (const line of result.lines) expectedByCategory[line.type] = add(expectedByCategory[line.type] ?? dec('0'), dec(line.amount));
  const expected = dec(result.totals.amount);
  const paid = paidTotal(payItems);
  const itemised = payItems.length > 0 && payItems.every((p) => p.category !== 'unitemised');
  const tolerance = mul(dec('0.01'), fromInt(result.lines.length));
  const shortfall = sub(expected, paid);
  const short = compare(shortfall, tolerance) > 0;

  const comparisons = [];
  if (itemised) {
    const paidByCategory = {};
    for (const p of payItems) paidByCategory[p.category] = add(paidByCategory[p.category] ?? dec('0'), dec(p.amount));
    for (const category of PAY_CATEGORIES.filter((c) => c !== 'unitemised' && (expectedByCategory[c] || paidByCategory[c]))) {
      const e = expectedByCategory[category] ?? dec('0');
      const p = paidByCategory[category] ?? dec('0');
      const linesInCategory = result.lines.filter((l) => l.type === category).length;
      const categoryShort = compare(sub(e, p), mul(dec('0.01'), fromInt(Math.max(1, linesInCategory)))) > 0;
      comparisons.push({ category, expected: toFixed(e, 2), paid: toFixed(p, 2), difference: toFixed(sub(p, e), 2), short: categoryShort });
    }
  }

  if (short) {
    const uncertain = [];
    if (!itemised) uncertain.push('pay was recorded as a total rather than by category');
    if (classification.outcome !== 'meets') uncertain.push(`the classification was confirmed although its criteria were assessed as "${(classification.outcome ?? 'unknown').replace(/_/g, ' ')}"${classification.reason ? ` (reason given: ${classification.reason})` : ''}`);
    if (uncertain.length) {
      finding('potential_discrepancy', 'possible_shortfall', 'Possibly paid less than the calculated minimum',
        `The calculated minimum for this period is ${money(expected)} and ${money(paid)} was recorded as paid, ${money(shortfall)} less. This may not be a discrepancy because ${uncertain.join(', and ')}.`,
        toFixed(shortfall, 2));
    } else {
      finding('confirmed_discrepancy', 'shortfall', 'Paid less than the calculated minimum',
        `Based on the recorded hours, the confirmed classification and the pay recorded by category, the calculated minimum for this period is ${money(expected)} and ${money(paid)} was recorded as paid: ${money(shortfall)} less than the minimum.`,
        toFixed(shortfall, 2));
    }
  } else {
    finding('no_discrepancy', 'paid_at_or_above', 'No discrepancy found',
      `${money(paid)} was recorded as paid against a calculated minimum of ${money(expected)}${isNegative(shortfall) ? `, ${money(sub(paid, expected))} above it` : ''}.`);
  }
  for (const c of comparisons.filter((x) => x.short)) {
    if (!short) {
      finding('unresolved_interpretation', `category_${c.category}`, `Less paid for ${label[c.category]} than calculated`,
        `$${c.paid} was recorded for ${label[c.category]} against $${c.expected} calculated, while the total paid is not below the minimum. Whether a payment above the minimum in one category can offset another depends on the award and the employment contract, so this needs a person's review.`);
    }
  }
  return finish({ findings, expected, paid, comparisons });
}

function paidTotal(items) {
  return sum(items.map((p) => dec(p.amount)));
}

function finish({ findings, expected, paid, comparisons }) {
  for (const f of findings) {
    const text = `${f.title} ${f.detail}`;
    for (const re of [...WORDING_FORBIDDEN.all, ...(WORDING_FORBIDDEN[f.category] ?? [])]) {
      if (re.test(text)) throw new Error(`Finding wording rule broken (${re}) in ${f.code}.`);
    }
  }
  const overall = SEVERITY.find((c) => findings.some((f) => f.category === c));
  return {
    expected: expected === null ? null : toFixed(expected, 2),
    paid: toFixed(paid, 2),
    difference: expected === null ? null : toFixed(sub(paid, expected), 2),
    comparisons,
    findings,
    overall,
  };
}

/** Validate recorded pay items. Returns problems (empty when valid). */
export function payItemProblems(items) {
  const problems = [];
  if (!Array.isArray(items) || items.length > 500) return [{ field: 'payItems', message: 'must be a list of at most 500 items' }];
  items.forEach((p, i) => {
    if (!PAY_CATEGORIES.includes(p?.category)) problems.push({ field: `payItems[${i}].category`, message: `must be one of: ${PAY_CATEGORIES.join(', ')}` });
    if (typeof p?.amount !== 'string' || !/^\d{1,10}(\.\d{1,2})?$/.test(p.amount)) problems.push({ field: `payItems[${i}].amount`, message: 'must be a decimal string with at most 2 decimal places, e.g. "250.00"' });
    if (p?.description !== undefined && (typeof p.description !== 'string' || p.description.length > 200)) problems.push({ field: `payItems[${i}].description`, message: 'must be text of at most 200 characters' });
  });
  return problems;
}
