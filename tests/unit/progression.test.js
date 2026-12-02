/**
 * Progression eligibility (Milestone 010, ADR-0021): each mechanism type,
 * estimated dates only when determinable, reviews, and "no invented
 * requirements". Pure; all data SYNTHETIC (tests/fixtures/classification).
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { evaluateProgression, ProgressionError } from '#progression/evaluate.js';
import { DefinitionError, validateDefinition } from '#rules/definition.js';

const fx = JSON.parse(await readFile(new URL('../fixtures/classification/synthetic-criteria.json', import.meta.url), 'utf8'));
export const PROGRESSION = {
  paths: [
    { id: 'l1-to-l2', from: 'level-1', to: 'level-2', clauseKey: '14.2', requirements: [
      { id: 'twelve-months', type: 'service_at_level', minMonths: 12, clauseKey: '14.2' },
      { id: 'certificate', type: 'qualification', anyOf: ['cert-ii', 'cert-iii'], clauseKey: '14.2' }] },
    { id: 'l1-to-l4', from: 'level-1', to: 'level-4', clauseKey: '15', requirements: [
      { id: 'leads-team', type: 'competency', description: 'SYNTHETIC: leads a production team safely', clauseKey: '15' }] },
    { id: 'l2-to-l3', from: 'level-2', to: 'level-3', clauseKey: '14.3', requirements: [
      { id: 'two-years', type: 'service_with_employer', minMonths: 24, clauseKey: '14.3' },
      { id: 'supervises', type: 'competency', description: 'SYNTHETIC: supervises other employees', clauseKey: '14.3' }] },
  ],
};
const base = {
  progression: PROGRESSION, content: fx.content, version: { id: 'v', label: 'SYNTHETIC v' }, ruleSet: { id: 'r', label: 'SYNTHETIC rules' },
  current: { classificationKey: 'level-1', since: '2026-01-01' }, employmentStart: '2025-01-15', asAt: '2026-06-01', reviews: [], sharedQualifications: [],
};
const run = (over = {}) => evaluateProgression({ ...base, ...over });
const path = (r, id) => r.paths.find((p) => p.pathId === id);
const req = (p, id) => p.requirements.find((x) => x.id === id);
const review = (pathId, requirementId, outcome, reviewedAt = '2026-05-01T00:00:00Z', extra = {}) => ({ id: `${pathId}-${requirementId}-${reviewedAt}`, pathId, requirementId, outcome, reviewedAt, ...extra });
const cert = { code: 'cert-ii', shareId: 'share-1' };

describe('service at level', () => {
  test('counted from the classification decision; met on a determinable date once everything else is met', () => {
    const p = path(run({ sharedQualifications: [cert], reviews: [review('l1-to-l2', 'certificate', 'accepted', undefined, { evidenceShareId: 'share-1' })] }), 'l1-to-l2');
    const t = req(p, 'twelve-months');
    assert.deepEqual([t.status, t.dueDate, t.evidence[0].months], ['unsatisfied', '2027-01-01', 5]);
    assert.deepEqual([p.status, p.estimatedDate], ['not_yet', '2027-01-01']);
  });

  test('with another requirement unknown there is no date, and the reason names it', () => {
    const p = path(run(), 'l1-to-l2');
    assert.deepEqual([p.status, p.estimatedDate], ['unknown', null]);
    assert.match(p.estimate, /No date can be estimated: certificate is not met or not yet known/);
  });
});

describe('qualification', () => {
  test('nothing shared: unknown, not unsatisfied (absence of evidence is not evidence)', () => {
    const q = req(path(run(), 'l1-to-l2'), 'certificate');
    assert.deepEqual([q.status, q.explanation], ['unknown', 'No matching qualification has been shared with the employer.']);
  });

  test('shared but not reviewed: unknown, awaiting review; accepted: satisfied', () => {
    assert.match(req(path(run({ sharedQualifications: [cert] }), 'l1-to-l2'), 'certificate').explanation, /awaiting the employer's review/);
    const accepted = req(path(run({ sharedQualifications: [cert], reviews: [review('l1-to-l2', 'certificate', 'accepted')] }), 'l1-to-l2'), 'certificate');
    assert.equal(accepted.status, 'satisfied');
    assert.deepEqual(accepted.evidence.map((e) => e.kind), ['shared_qualification', 'review']);
  });

  test('rejected: unsatisfied and the path is not eligible, unless other matching evidence is still to be reviewed', () => {
    const rejected = run({ sharedQualifications: [cert], reviews: [review('l1-to-l2', 'certificate', 'rejected', undefined, { evidenceShareId: 'share-1' })] });
    assert.deepEqual([req(path(rejected, 'l1-to-l2'), 'certificate').status, path(rejected, 'l1-to-l2').status, path(rejected, 'l1-to-l2').estimatedDate], ['unsatisfied', 'not_eligible', null]);
    const another = run({ sharedQualifications: [cert, { code: 'cert-iii', shareId: 'share-2' }], reviews: [review('l1-to-l2', 'certificate', 'rejected', undefined, { evidenceShareId: 'share-1' })] });
    assert.equal(req(path(another, 'l1-to-l2'), 'certificate').status, 'unknown');
  });

  test('a qualification outside the requirement does not count', () => {
    assert.match(req(path(run({ sharedQualifications: [{ code: 'other', shareId: 's' }] }), 'l1-to-l2'), 'certificate').explanation, /No matching qualification/);
  });
});

describe('service with employer', () => {
  test('counted from the employment start; whole months only', () => {
    const r = run({ current: { classificationKey: 'level-2', since: '2026-03-01' }, asAt: '2027-01-14', reviews: [review('l2-to-l3', 'supervises', 'accepted')] });
    const t = req(path(r, 'l2-to-l3'), 'two-years');
    assert.deepEqual([t.status, t.evidence[0].months, t.dueDate], ['unsatisfied', 23, '2027-01-15']);
    assert.deepEqual([path(r, 'l2-to-l3').status, path(r, 'l2-to-l3').estimatedDate], ['not_yet', '2027-01-15']);
    assert.equal(path(run({ current: { classificationKey: 'level-2', since: '2026-03-01' }, asAt: '2027-01-15', reviews: [review('l2-to-l3', 'supervises', 'accepted')] }), 'l2-to-l3').status, 'eligible');
  });
});

describe('competency', () => {
  test('never assumed: unknown until reviewed; the latest review counts', () => {
    assert.equal(req(path(run(), 'l1-to-l4'), 'leads-team').status, 'unknown');
    const later = run({ reviews: [review('l1-to-l4', 'leads-team', 'accepted', '2026-04-01T00:00:00Z'), review('l1-to-l4', 'leads-team', 'rejected', '2026-05-01T00:00:00Z')] });
    assert.equal(req(path(later, 'l1-to-l4'), 'leads-team').status, 'unsatisfied');
    const more = run({ reviews: [review('l1-to-l4', 'leads-team', 'needs_more')] });
    assert.equal(req(path(more, 'l1-to-l4'), 'leads-team').status, 'unknown');
  });

  test('all met: eligible now, with no estimate needed', () => {
    const p = path(run({ reviews: [review('l1-to-l4', 'leads-team', 'accepted')] }), 'l1-to-l4');
    assert.deepEqual([p.status, p.estimatedDate, p.estimate], ['eligible', null, 'Every requirement is met now.']);
  });
});

describe('no invented requirements', () => {
  const def = (progression) => ({ format: 'awardwise.rules/1', weekStartsOn: 'mon', ordinaryRate: { basis: 'per_hour' }, lineRounding: { places: 2, mode: 'half_up' }, classification: fx.classification, progression });

  test('a requirement without a clause, or with an unknown mechanism or code, is refused in the definition', () => {
    assert.doesNotThrow(() => validateDefinition(def(PROGRESSION)));
    const bad = structuredClone(PROGRESSION);
    delete bad.paths[0].requirements[0].clauseKey;
    bad.paths[0].requirements[1].anyOf = ['made-up'];
    bad.paths[1].requirements[0].type = 'feels_ready';
    assert.throws(() => validateDefinition(def(bad)), (e) => {
      assert.ok(e instanceof DefinitionError);
      const text = e.problems.map((p) => `${p.field}: ${p.message}`).join('\n');
      assert.match(text, /requirements\[0\]\.clauseKey: is required: every requirement must cite the clause/);
      assert.match(text, /made-up is not in classification\.qualifications/);
      assert.match(text, /must be service_at_level, service_with_employer, qualification or competency/);
      return true;
    });
  });

  test('a clause or classification the version does not have is refused at evaluation', () => {
    const content = structuredClone(fx.content);
    content.clauses = content.clauses.filter((c) => c.clause_key !== '14.3');
    assert.throws(() => run({ content }), (e) => e instanceof ProgressionError && e.code === 'criteria_mismatch' && /14\.3/.test(e.problems.map((p) => p.message).join()));
    const toNowhere = structuredClone(PROGRESSION);
    toNowhere.paths[0].to = 'level-9';
    assert.throws(() => run({ progression: toNowhere }), (e) => e.code === 'criteria_mismatch');
  });

  test('every requirement shown cites a clause of the version', () => {
    const clauses = new Set(fx.content.clauses.map((c) => c.clause_key));
    for (const p of run().paths) {
      assert.ok(clauses.has(p.clauseKey));
      for (const r of p.requirements) assert.ok(clauses.has(r.clauseKey), `${p.pathId}/${r.id}`);
    }
  });
});

test('only paths out of the current classification; deterministic', () => {
  const r = run();
  assert.deepEqual(r.paths.map((p) => p.pathId), ['l1-to-l2', 'l1-to-l4']);
  assert.equal(run().sha256, r.sha256);
  assert.match(run({ current: { classificationKey: 'level-4', since: '2026-01-01' } }).notes[0], /no progression out of SYNTHETIC Level 4/);
});
