/**
 * Investigation case compilers (ADR-0019): deterministic facts, stated
 * corrections, projections, data minimisation. Pure; all data SYNTHETIC.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { caseRef, compareForClassification, compileAwardChange, compileProgression } from '#investigations/compile.js';
import { generateCandidates } from '#classification/candidates.js';
import { FINDING_LABEL, toRunDto } from '#investigations/read.js';
import { createInvestigationClient } from '#investigations/client.js';
import { loadConfig } from '#platform/config.js';

const fx = JSON.parse(await readFile(new URL('../fixtures/classification/synthetic-criteria.json', import.meta.url), 'utf8'));
const pc = (key, cls, amount, basis = 'per_week', kind = 'minimum_rate') => ({ component_key: key, kind, classification_key: cls, rate_basis: basis, amount, percentage: null, effective_from: null });
const v = (rate, meal = '15.0000', classes = ['level-2']) => ({
  classifications: classes.map((k) => ({ classification_key: k })),
  payComponents: [pc('min:l2', 'level-2', rate), pc('min:l3', 'level-3', '1200.0000'), pc('meal', null, meal, 'per_occasion', 'expense_allowance')],
});
const base = {
  employmentId: 'emp-1', classification: { key: 'level-2', title: 'SYNTHETIC Level 2' }, instrument: { code: 'SYN000001', title: 'SYNTHETIC Award' },
  current: { version: { id: 'v1', label: 'SYN 2026', effectiveFrom: '2026-07-01' }, content: v('1000.0000') },
};
const obs = (type, id, content, observedAt, supersedes = []) => ({ type, id, label: `SYN ${id}`, effectiveFrom: '2027-07-01', observedAt, content, supersedes });

describe('award change facts', () => {
  test('a rate increase, other terms and a removed classification are computed exactly', () => {
    assert.deepEqual(compareForClassification(base.current.content, v('1035.0000'), 'level-2').facts,
      { 'classification.status': 'present', 'rate.direction': 'increase', 'terms.other': 'unchanged' });
    assert.deepEqual(compareForClassification(base.current.content, v('1000.0000', '15.5000'), 'level-2').facts,
      { 'classification.status': 'present', 'rate.direction': 'same', 'terms.other': 'changed' });
    assert.deepEqual(compareForClassification(base.current.content, v('1000.0000'), 'level-2').facts,
      { 'classification.status': 'present', 'rate.direction': 'same', 'terms.other': 'unchanged' });
    assert.deepEqual(compareForClassification(base.current.content, v('1000.0000', '15.0000', ['level-3']), 'level-2').facts, { 'classification.status': 'removed' });
    assert.deepEqual(compareForClassification(base.current.content, v('1000.00'), 'level-2').facts['rate.direction'], 'same', '4-place and 2-place decimals compare equal');
    const other = compareForClassification(base.current.content, { ...v('1000.0000'), payComponents: [...v('1000.0000').payComponents.slice(0, 1), pc('min:l3', 'level-3', '1300.0000'), pc('meal', null, '15.0000', 'per_occasion', 'expense_allowance')] }, 'level-2');
    assert.equal(other.facts['rate.direction'], 'same', "another classification's rate is not this employment's");
  });

  test('a reviewed publication that agrees with its draft corroborates it; one that differs replaces it', () => {
    const agree = compileAwardChange({ ...base, observations: [obs('draft_extraction', 'x1', v('1035.0000'), '2027-06-10T00:00:00Z'), obs('published_version', 'p1', v('1035.0000'), '2027-06-20T00:00:00Z', ['ex:x1'])] });
    assert.deepEqual(agree.input.evidence.records.map((r) => r.provenance.supersedes), [[], []]);
    const differ = compileAwardChange({ ...base, observations: [obs('draft_extraction', 'x1', v('1035.0000'), '2027-06-10T00:00:00Z'), obs('published_version', 'p1', v('1040.0000', '16.0000'), '2027-06-20T00:00:00Z', ['ex:x1'])] });
    assert.deepEqual(differ.input.evidence.records[1].provenance.supersedes, [differ.input.evidence.records[0].id]);
    assert.deepEqual(Object.values(differ.references).map((r) => r.type).sort(), ['draft_extraction', 'published_version']);
    assert.deepEqual(differ.input.scenario.stages.map((s) => s.asOf), ['2027-06-10T00:00:00Z', '2027-06-20T00:00:00Z']);
  });

  test('every explanation can be ruled out by a fact, and the rate change is stated in the explanation', () => {
    const c = compileAwardChange({ ...base, observations: [obs('draft_extraction', 'x1', v('1035.0000'), '2027-06-10T00:00:00Z')] });
    const h = Object.fromEntries(c.input.scenario.hypotheses.map((x) => [x.key, x]));
    assert.deepEqual(Object.keys(h), ['H-RATE-UP', 'H-NO-CHANGE', 'H-OTHER-TERMS', 'H-RECLASSIFY']);
    assert.match(h['H-RATE-UP'].statement, /\$1000\.0000 per_week → \$1035\.0000 per_week/);
    for (const x of Object.values(h)) assert.ok(x.rules.some((r) => r.decisive), `${x.key} can be refuted`);
  });
});

describe('progression', () => {
  const assess = (facts) => generateCandidates({ criteria: fx.classification, content: fx.content, facts, version: { id: 'v', label: 'v' }, ruleSet: { id: 'r', label: 'r' } });
  const decision = { id: 'd1', decidedAt: '2026-08-01T00:00:00Z', classificationKey: 'level-2', title: 'SYNTHETIC Level 2', snapshotOutcome: 'meets' };
  const run = (over) => compileProgression({ employmentId: 'emp-1', employmentStart: '2026-01-15', asAt: '2026-11-26', instrument: base.instrument, decision, assess, criteria: fx.classification, facts: { duties: ['operate-machine', 'supervise'], qualifications: ['cert-ii'] }, ...over });

  test('experience is counted from the start date, and the date experience alone brings a level within reach is projected', () => {
    const c = run();
    assert.deepEqual(c.projections, { 'level-3': '2027-01-15' });
    const records = c.input.evidence.records;
    assert.deepEqual(records.map((r) => r.observedAt), ['2026-08-01T00:00:00Z', '2026-11-26T00:00:00Z', '2027-01-15T00:00:00Z']);
    assert.equal(records[1].facts['criteria.level-3'], 'does_not_meet');
    assert.equal(records[2].facts['criteria.level-3'], 'meets');
    assert.match(records[2].content, /^PROJECTION/);
    assert.deepEqual(Object.keys(records[1].facts).sort(), Object.keys(records[2].facts).sort(), 'every assessment restates every criterion, so a later one makes the earlier out of date');
  });

  test('no projection where something other than experience is missing', () => {
    const c = run({ facts: { duties: ['operate-machine'], qualifications: ['cert-ii'] } });
    assert.deepEqual(c.projections, {});
    assert.equal(c.input.evidence.records.length, 2);
  });

  test('day-of-month: experience counts whole months only', () => {
    const c = run({ asAt: '2027-01-14' });
    assert.match(c.input.evidence.records[1].content, /with 11 months' experience/);
  });
});

describe('data minimisation and auditability', () => {
  test('cases carry an opaque reference, never the employment id or personal details', () => {
    const c = compileAwardChange({ ...base, employmentId: '40000000-0000-4000-8000-00000000000a', observations: [obs('draft_extraction', 'x1', v('1035.0000'), '2027-06-10T00:00:00Z')] });
    const text = JSON.stringify(c.input);
    assert.ok(!text.includes('40000000-0000-4000-8000-00000000000a'));
    assert.match(c.input.scenario.caseId, /^AW-AC-[0-9a-f]{10}$/);
    assert.equal(caseRef('award_change', 'e', 's'), caseRef('award_change', 'e', 's'), 'stable');
  });

  test('a finding is always labelled, and shows how each record bore on it', () => {
    const c = compileAwardChange({ ...base, observations: [obs('draft_extraction', 'x1', v('1035.0000'), '2027-06-10T00:00:00Z')] });
    const recordId = c.input.evidence.records[0].id;
    const dto = toRunDto({
      id: 'r1', case_id: 'c1', trigger: 'draft_extraction', status: 'completed', input: c.input, references: c.references,
      conclusion_state: 'leading', conclusion_statement: null, headline: 'Leading', input_sha256: 'a'.repeat(64), result_sha256: 'b'.repeat(64),
      result: { final: { pointsTo: 'H-RATE-UP', eliminated: ['H-NO-CHANGE'], supportedBy: [recordId], contradictedBy: [], hypothesis: null }, stages: [{ stage: 's1', conclusion: { state: 'leading', hypothesis: null }, changedFromPreviousStage: false, noLongerCounted: [] }] },
    });
    assert.deepEqual(dto.finding.label, FINDING_LABEL);
    assert.match(dto.finding.label.text, /not legal advice/);
    assert.equal(dto.finding.evidence[0].bearing, 'supports');
    assert.deepEqual(dto.finding.evidence[0].refersTo, { type: 'draft_extraction', id: 'x1' });
    assert.equal(dto.finding.explanations.find((e) => e.key === 'H-NO-CHANGE').ruledOut, true);
    assert.ok(!('trace' in dto), 'the full input, result and trace come only from the run endpoint');
  });

  test('the service must be local and authenticated', () => {
    const base = { DATABASE_URL: 'postgres://u:p@localhost/x' };
    assert.equal(createInvestigationClient(loadConfig(base)), null, 'unset: nothing is sent anywhere');
    assert.throws(() => loadConfig({ ...base, INVESTIGATION_SERVICE_URL: 'https://ai.example.com', INVESTIGATION_SERVICE_TOKEN: 'x'.repeat(40) }), /loopback or a private address/);
    assert.throws(() => loadConfig({ ...base, INVESTIGATION_SERVICE_URL: 'http://127.0.0.1:4330', INVESTIGATION_SERVICE_TOKEN: 'short' }), /at least 32 characters/);
    assert.ok(createInvestigationClient(loadConfig({ ...base, INVESTIGATION_SERVICE_URL: 'http://127.0.0.1:4330', INVESTIGATION_SERVICE_TOKEN: 'x'.repeat(40) })));
  });
});
