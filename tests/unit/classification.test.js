/**
 * Classification candidates and AI suggestion validation (Milestone 008).
 * Pure functions; all data SYNTHETIC (tests/fixtures/classification).
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { CandidateError, generateCandidates } from '#classification/candidates.js';
import { AiOutputError, createAiProvider, suggestionPrompt, validateSuggestion } from '#ai/suggestions.js';
import { DefinitionError, validateDefinition } from '#rules/definition.js';

const fx = JSON.parse(await readFile(new URL('../fixtures/classification/synthetic-criteria.json', import.meta.url), 'utf8'));
const run = (facts, over = {}) => generateCandidates({
  criteria: fx.classification, content: fx.content, facts,
  version: { id: 'v', label: 'SYNTHETIC v' }, ruleSet: { id: 'r', label: 'SYNTHETIC rules' }, ...over,
});
const outcomes = (a) => Object.fromEntries(a.candidates.map((c) => [c.classificationKey, c.outcome]));

describe('candidate generation', () => {
  test('one classification met: not ambiguous, but still only a candidate', () => {
    const a = run({ duties: ['pack'], qualifications: [], experienceMonths: 3 });
    assert.deepEqual(outcomes(a), { 'level-1': 'meets', 'level-2': 'does_not_meet', 'level-3': 'does_not_meet' });
    assert.equal(a.ambiguous, false);
    assert.equal(a.candidates[0].classificationKey, 'level-1');
    assert.ok(!('decision' in a) && !('classificationKey' in a), 'an assessment never names a decision');
  });

  test('several classifications met: ambiguous, all listed with their evidence', () => {
    const a = run({ duties: ['pack', 'operate-machine'], qualifications: ['cert-ii'] });
    assert.deepEqual(outcomes(a), { 'level-2': 'meets', 'level-1': 'meets', 'level-3': 'does_not_meet' });
    assert.equal(a.ambiguous, true);
    assert.deepEqual(a.candidates.map((c) => c.classificationKey), ['level-2', 'level-1', 'level-3'], 'met first, then higher level first');
    assert.match(a.notes[0], /2 classifications meet the criteria\. A person must decide/);
    const l3 = a.candidates.find((c) => c.classificationKey === 'level-3');
    assert.deepEqual(l3.unsatisfied.map((r) => r.id), ['operates-and-supervises']);
    assert.deepEqual(l3.unknown.map((r) => r.id), ['experience'], 'experience was not stated: unknown, not failed');
    assert.equal(l3.unknown[0].clauseKey, '14.3');
  });

  test('missing information: nothing met, two possible, so ambiguous; missing facts are named', () => {
    const a = run({ duties: ['operate-machine', 'supervise'] });
    assert.deepEqual(outcomes(a), { 'level-3': 'possible', 'level-2': 'possible', 'level-1': 'does_not_meet' });
    assert.equal(a.ambiguous, true);
    assert.deepEqual(a.missingFacts, ['qualifications', 'experienceMonths']);
    assert.match(a.notes.join(' '), /No classification is fully met; 2 could be/);
  });

  test('duties not stated are unknown for every classification, never assumed absent', () => {
    const a = run({ qualifications: ['cert-ii'], experienceMonths: 24 });
    assert.deepEqual(outcomes(a), { 'level-3': 'possible', 'level-2': 'possible', 'level-1': 'possible' });
    assert.deepEqual(a.missingFacts, ['duties']);
    assert.ok(a.candidates.every((c) => c.unsatisfied.length === 0));
  });

  test('an empty list is a known "none"; an absent fact is unknown', () => {
    assert.equal(outcomes(run({ duties: ['inspect'] }))['level-2'], 'possible');
    assert.equal(outcomes(run({ duties: ['inspect'], qualifications: [] }))['level-2'], 'does_not_meet');
  });

  test('classifications without criteria are reported as not assessed', () => {
    const a = run({ duties: ['pack'] });
    assert.deepEqual(a.notAssessed, ['level-4']);
    assert.ok(!a.candidates.some((c) => c.classificationKey === 'level-4'));
  });

  test('facts must use the award\'s codes; criteria must match the version', () => {
    assert.throws(() => run({ duties: ['juggle'] }), (e) => e instanceof CandidateError && e.code === 'facts_invalid');
    assert.throws(() => run({ experienceMonths: 1.5 }), (e) => e.code === 'facts_invalid');
    assert.throws(() => run({ name: 'Sam' }), (e) => e.code === 'facts_invalid', 'no free-form personal facts');
    const content = structuredClone(fx.content);
    content.clauses = content.clauses.filter((c) => c.clause_key !== '14.3');
    assert.throws(() => run({ duties: ['pack'] }, { content }), (e) => e.code === 'criteria_mismatch');
    assert.throws(() => run({ duties: ['pack'] }, { criteria: { duties: [], qualifications: [], criteria: [] } }), (e) => e.code === 'no_criteria');
  });

  test('deterministic: the same facts give the same assessment and hash', () => {
    const facts = { duties: ['operate-machine', 'pack'], qualifications: ['cert-ii'], experienceMonths: 6 };
    const a = run(facts);
    const b = run({ ...facts, duties: ['pack', 'operate-machine', 'pack'] });
    assert.equal(a.sha256, b.sha256, 'order and duplicates in the facts do not matter');
    assert.equal(JSON.stringify(a), JSON.stringify(b));
  });
});

describe('criteria are part of the rule definition', () => {
  const base = { format: 'awardwise.rules/1', weekStartsOn: 'mon', ordinaryRate: { basis: 'per_hour' }, lineRounding: { places: 2, mode: 'half_up' } };
  test('the synthetic criteria are valid', () => {
    assert.doesNotThrow(() => validateDefinition({ ...base, classification: fx.classification }));
  });
  test('requirements must use catalogued codes and be unambiguous', () => {
    const c = structuredClone(fx.classification);
    c.criteria[0].requirements[0].anyOf = ['juggle'];
    c.criteria[1].requirements[0].allOf = ['inspect'];
    c.criteria.push({ ...c.criteria[2] });
    c.duties.push({ ...c.duties[0] });
    assert.throws(() => validateDefinition({ ...base, classification: c }), (e) => {
      assert.ok(e instanceof DefinitionError);
      const msgs = e.problems.map((p) => `${p.field}: ${p.message}`).join('\n');
      for (const m of [/juggle is not in the duty catalogue/, /needs exactly one of anyOf or allOf/, /duplicate criteria for level-3/, /duplicate code pack/]) assert.match(msgs, m);
      return true;
    });
  });
});

describe('AI suggestions (ADR-0018)', () => {
  const assessment = run({ duties: ['pack', 'operate-machine'], qualifications: ['cert-ii'] });
  const ctx = { candidateKeys: assessment.candidates.map((c) => c.classificationKey), clauseKeys: fx.content.clauses.map((c) => c.clause_key) };

  test('no provider is configured by default', () => {
    assert.equal(createAiProvider({ AI_PROVIDER: 'none' }), null);
  });

  test('the provider sees only coded facts and criteria', () => {
    const prompt = suggestionPrompt(assessment, fx.classification);
    assert.deepEqual(Object.keys(prompt).sort(), ['candidates', 'duties', 'facts', 'qualifications', 'responseSchema', 'task']);
    assert.deepEqual(Object.keys(prompt.facts).sort(), ['duties', 'qualifications']);
  });

  test('output must name an assessed classification and cite clauses of the version', () => {
    const ok = validateSuggestion({ classificationKey: 'level-2', rationale: 'Operates a press with a certificate.', citedClauses: ['14.2', '14.2'] }, ctx);
    assert.deepEqual(ok, { classificationKey: 'level-2', rationale: 'Operates a press with a certificate.', citedClauses: ['14.2'] });
    for (const bad of [
      { classificationKey: 'level-9', rationale: 'x', citedClauses: ['14.2'] },
      { classificationKey: 'level-2', rationale: 'x', citedClauses: ['99'] },
      { classificationKey: 'level-2', rationale: '', citedClauses: ['14.2'] },
      { classificationKey: 'level-2', rationale: 'x', citedClauses: ['14.2'], decision: 'confirmed' },
      'level-2',
    ]) assert.throws(() => validateSuggestion(bad, ctx), AiOutputError, JSON.stringify(bad));
  });
});
