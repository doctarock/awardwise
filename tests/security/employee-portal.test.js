/**
 * The employee portal at the database (Milestone 012, ADR-0027): what an
 * employee reads of an employer is limited to their own employments over a
 * verified link; pay assessments only once shared; sharing is append-only
 * and made by a person; disputes are raised only over the person's own
 * verified link and answered only by another member of the organisation.
 * All data is SYNTHETIC (tests/helpers/fixtures.js).
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext, IDS, seedTwoTenants } from '../helpers/fixtures.js';

let app;
let owner;
const A = { userId: IDS.userA, orgId: IDS.orgA };
const B = { userId: IDS.userB, orgId: IDS.orgB };
const personA = { userId: IDS.personA };
const code = (p) => p.then(() => null, (e) => e.code);
const rows = async (ctx, sql, params = []) => (await asContext(app, ctx, (c) => c.query(sql, params))).rows;

/** A second, unshared assessment of employment A (as tenant A's owner). */
async function unsharedAssessment() {
  return (await asContext(app, A, (c) => c.query(
    `INSERT INTO compliance.assessments (organisation_id, employment_id, period_start, period_end, engine, input, input_sha256, result, result_sha256, overall_category, trigger)
     VALUES ($1, $2, '2026-08-10', '2026-08-16', 'synthetic', '{}'::jsonb, repeat('c', 64), '{"reconciliation":{"comparisons":[]}}'::jsonb, repeat('d', 64), 'missing_information', 'employer') RETURNING id`,
    [IDS.orgA, IDS.employmentA]))).rows[0].id;
}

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

describe('what the employee reads', () => {
  test('classification requests and decisions on their own employment only', async () => {
    const mine = await rows(personA, 'SELECT organisation_id FROM classification.decisions');
    assert.ok(mine.length >= 1 && mine.every((r) => r.organisation_id === IDS.orgA));
    assert.deepEqual((await rows(personA, 'SELECT organisation_id FROM classification.requests')).map((r) => r.organisation_id), [IDS.orgA]);
    assert.deepEqual(await rows(personA, 'SELECT id FROM classification.ai_suggestions'), [], 'never the AI suggestions');
    assert.deepEqual(await rows({ userId: IDS.userOutsider }, 'SELECT id FROM classification.decisions'), []);
  });

  test('the workplace of their own employment only', async () => {
    assert.deepEqual((await rows(personA, 'SELECT id FROM tenancy.workplaces')).map((r) => r.id), [IDS.workplaceA]);
  });

  test('shared assessments only, with their findings and remediation', async () => {
    const extra = await unsharedAssessment();
    assert.deepEqual((await rows(personA, 'SELECT id FROM compliance.assessments')).map((r) => r.id), [IDS.assessmentA]);
    assert.deepEqual((await rows(personA, 'SELECT id FROM compliance.findings')).map((r) => r.id), [IDS.findingA]);
    assert.deepEqual((await rows(personA, 'SELECT id FROM compliance.remediations')).map((r) => r.id), [IDS.remediationA]);
    assert.deepEqual(await rows(personA, 'SELECT id FROM compliance.assessments WHERE id = $1', [extra]), []);
    assert.deepEqual(await rows({ userId: IDS.personB }, 'SELECT id FROM compliance.assessments WHERE organisation_id = $1', [IDS.orgA]), []);
  });
});

describe('sharing an assessment', () => {
  test('a person shares a current assessment; the sharer is stamped; it is append-only', async () => {
    const id = await unsharedAssessment();
    assert.equal(await code(asContext(app, A, (c) => c.query('INSERT INTO compliance.assessment_releases (organisation_id, assessment_id, employment_id, released_by) VALUES ($1, $2, $3, $4)',
      [IDS.orgA, id, IDS.employmentA, IDS.userB]))), '42501', 'the sharer cannot be supplied');
    const r = (await rows(A, 'INSERT INTO compliance.assessment_releases (organisation_id, assessment_id, employment_id) VALUES ($1, $2, $3) RETURNING *',
      [IDS.orgA, id, IDS.employmentB]))[0];
    assert.equal(r.released_by, IDS.userA);
    assert.equal(r.employment_id, IDS.employmentA, 'the employment is the assessment\'s, whatever is supplied');
    for (const sql of ['UPDATE compliance.assessment_releases SET released_at = now() WHERE id = $1', 'DELETE FROM compliance.assessment_releases WHERE id = $1']) {
      assert.equal(await code(asContext(app, A, (c) => c.query(sql, [r.id]))), '42501', sql);
    }
    assert.equal(await code(asContext(app, A, (c) => c.query('INSERT INTO compliance.assessment_releases (organisation_id, assessment_id, employment_id) VALUES ($1, $2, $3)', [IDS.orgA, id, IDS.employmentA]))), '23505', 'once');
  });

  test('a person is required; the employee cannot share; another tenant cannot share', async () => {
    const id = await unsharedAssessment();
    const insert = (ctx) => code(asContext(app, ctx, (c) => c.query('INSERT INTO compliance.assessment_releases (organisation_id, assessment_id, employment_id) VALUES ($1, $2, $3)', [IDS.orgA, id, IDS.employmentA])));
    assert.ok(['42501', '23503'].includes(await insert({ orgId: IDS.orgA })), 'no person');
    assert.ok(['42501', '23503'].includes(await insert(personA)), 'the employee');
    assert.ok(['42501', '23503'].includes(await insert(B)), 'tenant B');
  });

  test('a carried release only follows a reassessment of a shared assessment', async () => {
    const id = await unsharedAssessment();
    assert.equal(await code(asContext(app, A, (c) => c.query(
      'INSERT INTO compliance.assessment_releases (organisation_id, assessment_id, employment_id, carried_from_id) VALUES ($1, $2, $3, $4)',
      [IDS.orgA, id, IDS.employmentA, IDS.assessmentA]))), '23514');
  });
});

describe('disputes', () => {
  const raise = (ctx, extra = {}) => asContext(app, ctx, (c) => c.query(
    `INSERT INTO workforce.disputes (organisation_id, link_id, employee_record_id, employment_id, subject, assessment_id, statement)
     VALUES ($1, $2, $3, $4, $5, $6, 'SYNTHETIC') RETURNING *`,
    [extra.org ?? IDS.orgA, extra.link ?? IDS.linkA, extra.employee ?? IDS.employeeA, extra.employment ?? IDS.employmentA, extra.subject ?? 'pay', extra.assessment ?? null]));

  test('raised only over the person\'s own verified link; the raiser is stamped', async () => {
    const d = (await raise(personA)).rows[0];
    assert.equal(d.raised_by, IDS.personA);
    assert.equal(d.status, 'open');
    assert.equal(await code(raise({ userId: IDS.personB })), '42501', 'someone else\'s link');
    assert.equal(await code(raise(A)), '42501', 'the employer cannot raise one');
    assert.ok(['23503', '23514'].includes(await code(raise(personA, { employment: IDS.employmentB, org: IDS.orgA }))), 'an employment of another organisation');
    assert.equal(await code(raise(personA, { assessment: await unsharedAssessment() })), '23514', 'an assessment not shared with them');
  });

  test('the employee withdraws; only another member answers; closed is final', async () => {
    const d1 = (await raise(personA)).rows[0];
    assert.equal(await code(asContext(app, A, (c) => c.query("UPDATE workforce.disputes SET status = 'withdrawn' WHERE id = $1", [d1.id]))), '42501', 'the employer cannot withdraw it');
    assert.equal(await code(asContext(app, personA, (c) => c.query("UPDATE workforce.disputes SET status = 'resolved', outcome = 'agreed', response = 'x' WHERE id = $1", [d1.id]))), '42501', 'nor answer their own');
    await asContext(app, personA, (c) => c.query("UPDATE workforce.disputes SET status = 'withdrawn' WHERE id = $1", [d1.id]));
    assert.equal(await code(asContext(app, personA, (c) => c.query("UPDATE workforce.disputes SET status = 'open' WHERE id = $1", [d1.id]))), '55000', 'final');

    const d2 = (await raise(personA)).rows[0];
    assert.equal(await code(asContext(app, A, (c) => c.query("UPDATE workforce.disputes SET status = 'resolved', outcome = 'agreed' WHERE id = $1", [d2.id]))), '55000', 'a response is required');
    const n = (await asContext(app, B, (c) => c.query("UPDATE workforce.disputes SET status = 'resolved', outcome = 'agreed', response = 'x' WHERE id = $1", [d2.id]))).rowCount;
    assert.equal(n, 0, 'another tenant cannot see it');
    const done = (await asContext(app, A, (c) => c.query("UPDATE workforce.disputes SET status = 'resolved', outcome = 'not_agreed', response = 'SYNTHETIC' WHERE id = $1 RETURNING *", [d2.id]))).rows[0];
    assert.equal(done.resolved_by, IDS.userA);
    assert.ok(done.closed_at);
    assert.equal(await code(asContext(app, personA, (c) => c.query("UPDATE workforce.disputes SET statement = 'changed' WHERE id = $1", [d2.id]))), '42501', 'the statement never changes');
  });

  test('each side sees its own; nobody else does', async () => {
    assert.ok((await rows(personA, 'SELECT organisation_id FROM workforce.disputes')).every((r) => r.organisation_id === IDS.orgA));
    assert.deepEqual(await rows(B, 'SELECT id FROM workforce.disputes WHERE organisation_id = $1', [IDS.orgA]), []);
    assert.deepEqual(await rows({ userId: IDS.userOutsider }, 'SELECT id FROM workforce.disputes'), []);
    assert.deepEqual(await rows({ userId: IDS.personB }, 'SELECT id FROM workforce.disputes WHERE organisation_id = $1', [IDS.orgA]), []);
  });
});

// Last: it ends tenant A's link, which cannot be restored through the application.
describe('ending the link', () => {
  test('access ends with the link', async () => {
    const disputes = (await rows(personA, 'SELECT id FROM workforce.disputes')).length;
    await asContext(app, personA, (c) => c.query("UPDATE workforce.employment_links SET status = 'ended' WHERE id = $1", [IDS.linkA]));
    for (const t of ['compliance.assessments', 'compliance.findings', 'compliance.remediations', 'compliance.assessment_releases', 'classification.decisions', 'tenancy.workplaces']) {
      assert.deepEqual(await rows(personA, `SELECT 1 FROM ${t}`), [], t);
    }
    assert.equal((await rows(personA, 'SELECT id FROM workforce.disputes')).length, disputes, 'their own disputes stay theirs');
  });
});
