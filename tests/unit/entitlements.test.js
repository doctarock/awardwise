/**
 * Entitlements (Milestone 012, ADR-0027) against the SYNTHETIC award: every
 * value comes from a pay component or the rule set, cites its clause, and
 * what the data does not state is listed as a gap, never filled in.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { entitlementsFor } from '#rules/entitlements.js';

const award = JSON.parse(await readFile(new URL('../fixtures/rules/synthetic-award.json', import.meta.url), 'utf8'));
const base = (over = {}) => entitlementsFor({
  definition: award.definition, version: { id: award.version.id, label: award.version.label }, ruleSet: { id: award.ruleSet.id, label: award.ruleSet.label },
  content: award.content, classificationKey: 'level-1', employmentType: 'casual', asAt: '2026-08-10', ...over,
});

test('the ordinary hourly rate is derived from the weekly minimum as a calculation derives it', () => {
  const e = base();
  const weekly = award.content.payComponents.find((pc) => pc.component_key === 'min:level-1');
  assert.equal(e.ordinaryHourlyRate.fromComponent, 'min:level-1');
  assert.equal(e.ordinaryHourlyRate.amount, String(Number(weekly.amount)));
  assert.equal(e.ordinaryHourlyRate.divisor, award.definition.ordinaryRate.divisor);
  assert.equal(Number(e.ordinaryHourlyRate.hourlyRate), Number(weekly.amount) / Number(award.definition.ordinaryRate.divisor));
});

test('casual loading, penalties and minimum engagement follow the employment type', () => {
  const casual = base();
  const full = base({ employmentType: 'full_time' });
  assert.ok(casual.casualLoading && casual.casualLoading.basis === 'percentage_of_rate');
  assert.equal(full.casualLoading, null);
  const ids = (e) => e.penalties.map((p) => p.id).sort();
  const forType = (t) => award.definition.penalties.filter((p) => p.employmentTypes.includes(t)).map((p) => p.id).sort();
  assert.deepEqual(ids(casual), forType('casual'));
  assert.deepEqual(ids(full), forType('full_time'));
  assert.equal(Boolean(casual.minimumEngagement), award.definition.minimumEngagement?.some((m) => m.employmentTypes.includes('casual')) ?? false);
});

test('nothing is invented: every item is a known component and cites a clause of the version', () => {
  const e = base();
  const keys = new Set(award.content.payComponents.map((pc) => pc.component_key));
  const clauses = new Set(award.content.clauses.map((c) => c.clause_key));
  for (const item of [...e.minimumRates, ...e.penalties, ...e.allowances, ...e.overtime.flatMap((o) => o.tiers), e.casualLoading]) assert.ok(keys.has(item.componentKey), item.componentKey);
  for (const item of [...e.minimumRates, ...e.penalties, ...e.allowances, ...e.overtime, e.casualLoading, ...(e.classification.clauseKey ? [e.classification] : [])]) assert.ok(clauses.has(item.clauseKey), JSON.stringify(item));
  assert.deepEqual(e.gaps, []);
});

test('what the data does not state is a gap, not a guess', () => {
  const content = { ...award.content, payComponents: award.content.payComponents.filter((pc) => pc.component_key !== 'min:level-1') };
  const e = base({ content });
  assert.equal(e.ordinaryHourlyRate, null);
  assert.deepEqual(e.minimumRates, []);
  assert.deepEqual(e.gaps.map((g) => g.item).sort(), ['minimum_rate', 'ordinary_rate']);
  const unknown = base({ classificationKey: 'level-9' });
  assert.equal(unknown.classification, null);
  assert.equal(unknown.gaps[0].item, 'classification');
});

test('a date outside a component\'s effect leaves it out', () => {
  const content = { ...award.content, payComponents: award.content.payComponents.map((pc) => (pc.component_key === 'casual-loading' ? { ...pc, effective_from: '2027-01-01' } : pc)) };
  const e = base({ content });
  assert.equal(e.casualLoading, null);
  assert.ok(e.gaps.some((g) => g.item === 'casual_loading'));
});
