/**
 * Compliance reconciliation and findings (Milestone 009, ADR-0020): the five
 * categories, the rounding tolerance, set-off left to a person, wording rules
 * and determinism. Uses the rules engine on the SYNTHETIC award of
 * tests/fixtures/rules (case ft-weekday-overtime: $190.00 ordinary + $15.00
 * overtime = $205.00, worked out by hand in Milestone 006).
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { evaluate } from '#rules/evaluate.js';
import { CATEGORIES, payItemProblems, reconcile, WORDING_FORBIDDEN } from '#compliance/reconcile.js';

const award = JSON.parse(await readFile(new URL('../fixtures/rules/synthetic-award.json', import.meta.url), 'utf8'));
const { cases } = JSON.parse(await readFile(new URL('../fixtures/rules/cases.json', import.meta.url), 'utf8'));
const result = evaluate({ ...award, input: cases.find((c) => c.name === 'ft-weekday-overtime').input });
const met = { outcome: 'meets', reason: null };
const run = (payItems, over = {}) => reconcile({ evaluation: { result }, payItems, classification: met, missing: [], ...over });
const item = (category, amount) => ({ category, amount });
const categories = (r) => r.findings.map((f) => f.category);

describe('the five categories', () => {
  test('paid in full, by category: no discrepancy', () => {
    const r = run([item('ordinary', '190.00'), item('overtime', '15.00')]);
    assert.deepEqual(categories(r), ['no_discrepancy']);
    assert.deepEqual([r.expected, r.paid, r.difference, r.overall], ['205.00', '205.00', '0.00', 'no_discrepancy']);
    assert.deepEqual(r.comparisons.map((c) => [c.category, c.expected, c.paid, c.short]), [['ordinary', '190.00', '190.00', false], ['overtime', '15.00', '15.00', false]]);
  });

  test('less paid on complete, itemised inputs and a fully met classification: a confirmed discrepancy with its amount', () => {
    const r = run([item('ordinary', '190.00'), item('overtime', '10.00')]);
    assert.deepEqual(categories(r), ['confirmed_discrepancy']);
    assert.equal(r.findings[0].amount, '5.00');
    assert.match(r.findings[0].detail, /\$205\.00.*\$200\.00.*\$5\.00 less than the minimum/);
  });

  test('the same shortfall with pay recorded only as a total: a potential discrepancy, saying why', () => {
    const r = run([item('unitemised', '200.00')]);
    assert.deepEqual(categories(r), ['potential_discrepancy']);
    assert.match(r.findings[0].detail, /recorded as a total/);
    assert.equal(r.comparisons.length, 0, 'no per-category comparison without categories');
  });

  test('a classification confirmed although its criteria were not all met makes a shortfall potential', () => {
    const r = run([item('ordinary', '190.00'), item('overtime', '10.00')], { classification: { outcome: 'possible', reason: 'SYNTHETIC: duties seen in person' } });
    assert.deepEqual(categories(r), ['potential_discrepancy']);
    assert.match(r.findings[0].detail, /assessed as "possible" \(reason given: SYNTHETIC: duties seen in person\)/);
  });

  test('within one cent per calculated line is rounding, not a discrepancy', () => {
    assert.deepEqual(categories(run([item('ordinary', '189.99'), item('overtime', '14.99')])), ['no_discrepancy'], '2 lines: up to $0.02');
    assert.deepEqual(categories(run([item('ordinary', '189.98'), item('overtime', '14.99')])), ['confirmed_discrepancy'], '$0.03 is more than rounding');
  });

  test('a category short while the total is not: left to a person (set-off), not called a discrepancy', () => {
    const r = run([item('ordinary', '200.00'), item('overtime', '5.00')]);
    assert.deepEqual(categories(r), ['no_discrepancy', 'unresolved_interpretation']);
    assert.equal(r.findings[1].code, 'category_overtime');
    assert.match(r.findings[1].detail, /depends on the award and the employment contract/);
    assert.equal(r.overall, 'unresolved_interpretation', 'the overall category is the one needing attention');
  });

  test('paid above the minimum is not a discrepancy and says by how much', () => {
    const r = run([item('ordinary', '250.00'), item('overtime', '15.00')]);
    assert.deepEqual(categories(r), ['no_discrepancy']);
    assert.match(r.findings[0].detail, /\$60\.00 above it/);
  });

  test('the engine refusing: interpretation or missing information, never a calculated figure', () => {
    const asStated = reconcile({ evaluation: { refusal: { reason: 'allowance_as_stated', message: 'Allowance x has its basis only as wording' } }, payItems: [item('ordinary', '1.00')], classification: met, missing: [] });
    assert.deepEqual([categories(asStated), asStated.expected], [['unresolved_interpretation'], null]);
    const unknown = reconcile({ evaluation: { refusal: { reason: 'rule_set_not_in_effect', message: 'No rule set' } }, payItems: [item('ordinary', '1.00')], classification: met, missing: [] });
    assert.deepEqual(categories(unknown), ['missing_information']);
  });

  test('missing inputs are reported and nothing is calculated', () => {
    const r = reconcile({ evaluation: {}, payItems: [], classification: { outcome: null, reason: null }, missing: [{ code: 'classification', text: 'No confirmed classification.' }, { code: 'pay', text: 'No pay recorded.' }] });
    assert.deepEqual(r.findings.map((f) => f.code), ['missing_classification', 'missing_pay']);
    assert.equal(r.expected, null);
    assert.equal(r.overall, 'missing_information');
  });
});

describe('wording and determinism', () => {
  const all = [
    run([item('ordinary', '190.00'), item('overtime', '15.00')]), run([item('ordinary', '190.00'), item('overtime', '10.00')]),
    run([item('unitemised', '200.00')]), run([item('ordinary', '190.00'), item('overtime', '10.00')], { classification: { outcome: 'does_not_meet', reason: 'x' } }),
    run([item('ordinary', '200.00'), item('overtime', '5.00')]), run([item('ordinary', '250.00'), item('overtime', '15.00')]),
  ];

  test('findings never use legal conclusions, and a potential discrepancy never says "underpaid"', () => {
    const seen = new Set();
    for (const r of all) {
      for (const f of r.findings) {
        seen.add(f.category);
        const text = `${f.title} ${f.detail}`;
        for (const re of WORDING_FORBIDDEN.all) assert.doesNotMatch(text, re, f.code);
        if (f.category === 'potential_discrepancy') for (const re of WORDING_FORBIDDEN.potential_discrepancy) assert.doesNotMatch(text, re, f.code);
      }
    }
    assert.deepEqual([...seen].sort(), CATEGORIES.filter((c) => c !== 'missing_information').sort());
    assert.match(all[2].findings[0].title, /^Possibly/);
  });

  test('the same inputs give the same findings, word for word', () => {
    const payItems = [item('ordinary', '190.00'), item('overtime', '10.00')];
    assert.equal(JSON.stringify(run(payItems)), JSON.stringify(run(structuredClone(payItems))));
  });

  test('pay items are checked: known categories, money as 2-decimal strings', () => {
    assert.deepEqual(payItemProblems([item('ordinary', '1.00')]), []);
    const p = payItemProblems([{ category: 'bonus', amount: 5 }, item('ordinary', '1.005')]);
    assert.deepEqual(p.map((x) => x.field), ['payItems[0].category', 'payItems[0].amount', 'payItems[1].amount']);
  });
});
