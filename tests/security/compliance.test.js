/**
 * Compliance (Milestone 009, ADR-0020), enforced by the database:
 * assessments are immutable except for supersession by the reassessment that
 * names them; findings are written with their assessment and never change;
 * only the system actor records reassessments after a rule change; a person
 * is needed for everything else; remediation is opened only for a
 * discrepancy, closed with a stamp, and final once closed.
 * All data is SYNTHETIC (tests/helpers/fixtures.js).
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { withTransaction } from '#platform/db.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext, IDS, seedTwoTenants } from '../helpers/fixtures.js';

let app;
let owner;
const A = { userId: IDS.userA, orgId: IDS.orgA };
const insertAssessment = (c, trigger = 'employer', extra = '', params = []) => c.query(
  `INSERT INTO compliance.assessments (organisation_id, employment_id, period_start, period_end, engine, input, input_sha256, result, result_sha256, overall_category, trigger${extra ? ', supersedes_id' : ''})
   VALUES ($1, $2, '2026-08-10', '2026-08-16', 'synthetic', '{}'::jsonb, repeat('c', 64), '{}'::jsonb, repeat('d', 64), 'no_discrepancy', $3${extra ? ', $4' : ''}) RETURNING id`,
  [IDS.orgA, IDS.employmentA, trigger, ...params]);

before(async () => {
  await resetTestDatabase();
  owner = ownerPool();
  app = appPool(4);
  await seedTwoTenants(owner);
});

after(async () => {
  await app.end();
  await owner.end();
});

describe('compliance integrity', () => {
  test('an assessment cannot be changed, only superseded; not even by the owner', async () => {
    await assert.rejects(asContext(app, A, (c) => c.query("UPDATE compliance.assessments SET expected_total = '1.00' WHERE id = $1", [IDS.assessmentA])), { code: '42501' });
    await assert.rejects(owner.query("UPDATE compliance.assessments SET result = '{}'::jsonb WHERE id = $1", [IDS.assessmentA]), { code: '55000' });
    await assert.rejects(asContext(app, A, (c) => c.query('DELETE FROM compliance.assessments WHERE id = $1', [IDS.assessmentA])), { code: '42501' });
  });

  test('superseding needs the reassessment that names the old assessment', async () => {
    const unrelated = (await asContext(app, A, (c) => insertAssessment(c))).rows[0].id;
    await assert.rejects(asContext(app, A, (c) => c.query("UPDATE compliance.assessments SET status = 'superseded', superseded_by_id = $2 WHERE id = $1", [IDS.assessmentA, unrelated])), { code: '23514' });
    await asContext(app, A, async (c) => {
      const next = (await insertAssessment(c, 'manual_reassessment', 'supersedes', [unrelated])).rows[0].id;
      await c.query("UPDATE compliance.assessments SET status = 'superseded', superseded_by_id = $2 WHERE id = $1", [unrelated, next]);
    });
    await assert.rejects(asContext(app, A, (c) => c.query("UPDATE compliance.assessments SET status = 'current' WHERE id = $1", [unrelated])), { code: '55000' }, 'superseded is final');
  });

  test('an assessment needs a person; a rule-change reassessment needs the system actor', async () => {
    await assert.rejects(asContext(app, { orgId: IDS.orgA }, (c) => insertAssessment(c)), { code: '42501' });
    await assert.rejects(asContext(app, A, (c) => insertAssessment(c, 'rule_change')), { code: '42501' });
    const created = await asContext(app, A, async (c) => (await c.query('SELECT created_by FROM compliance.assessments WHERE id = $1', [(await insertAssessment(c)).rows[0].id])).rows[0].created_by);
    assert.equal(created, IDS.userA, 'the creator is the session user');
  });

  test('findings are written with their assessment and never changed', async () => {
    await assert.rejects(asContext(app, A, (c) => c.query(
      "INSERT INTO compliance.findings (organisation_id, assessment_id, ordinal, category, code, title, detail) VALUES ($1, $2, 9, 'no_discrepancy', 'late', 'x', 'x')",
      [IDS.orgA, IDS.assessmentA])), { code: '55000' }, 'not later, in another transaction');
    for (const sql of ["UPDATE compliance.findings SET category = 'no_discrepancy' WHERE id = $1", 'DELETE FROM compliance.findings WHERE id = $1']) {
      await assert.rejects(asContext(app, A, (c) => c.query(sql, [IDS.findingA])), { code: '42501' }, sql);
    }
  });

  test('remediation: a person, a discrepancy, stamped when closed, final once closed', async () => {
    const noPerson = await asContext(app, { orgId: IDS.orgA }, (c) => c.query("UPDATE compliance.remediations SET status = 'in_progress' WHERE id = $1", [IDS.remediationA]));
    assert.equal(noPerson.rowCount, 0, 'without a person there is no organisation context: nothing is visible or changed');
    await assert.rejects(asContext(app, A, (c) => c.query("UPDATE compliance.remediations SET status = 'resolved' WHERE id = $1", [IDS.remediationA])), { code: '23514' }, 'a resolution note is required');
    await asContext(app, A, (c) => c.query("UPDATE compliance.remediations SET status = 'resolved', resolution_note = 'SYNTHETIC' WHERE id = $1", [IDS.remediationA]));
    const r = (await owner.query('SELECT closed_by, closed_at FROM compliance.remediations WHERE id = $1', [IDS.remediationA])).rows[0];
    assert.equal(r.closed_by, IDS.userA);
    assert.ok(r.closed_at);
    await assert.rejects(asContext(app, A, (c) => c.query("UPDATE compliance.remediations SET status = 'in_progress' WHERE id = $1", [IDS.remediationA])), { code: '55000' });
    const noDiscrepancy = await asContext(app, A, async (c) => {
      const a = (await insertAssessment(c)).rows[0].id;
      return (await c.query("INSERT INTO compliance.findings (organisation_id, assessment_id, ordinal, category, code, title, detail) VALUES ($1, $2, 0, 'no_discrepancy', 'ok', 'x', 'x') RETURNING id", [IDS.orgA, a])).rows[0].id;
    });
    await assert.rejects(asContext(app, A, (c) => c.query('INSERT INTO compliance.remediations (organisation_id, finding_id) VALUES ($1, $2)', [IDS.orgA, noDiscrepancy])), { code: '23514' });
  });

  test('the system actor reassesses but reads no employment or classification data, and writes no remediation', async () => {
    const asRole = (fn) => withTransaction(app, async (c) => {
      await c.query('SET LOCAL ROLE awardwise_compliance');
      return fn(c);
    });
    assert.equal((await asRole((c) => c.query('SELECT id FROM compliance.assessments'))).rows.length > 1, true, 'it sees assessments across organisations');
    for (const sql of ['SELECT * FROM workforce.employments LIMIT 1', 'SELECT * FROM classification.decisions LIMIT 1', 'SELECT * FROM compliance.remediations LIMIT 1']) {
      await assert.rejects(asRole((c) => c.query(sql)), { code: '42501' }, sql);
    }
    const r = (await owner.query("SELECT m.inherit_option FROM pg_auth_members m WHERE m.roleid = 'awardwise_compliance'::regrole AND m.member = 'awardwise_app'::regrole")).rows[0];
    assert.equal(r.inherit_option, false);
  });
});
