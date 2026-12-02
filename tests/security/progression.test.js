/**
 * Progression reviews (Milestone 010, ADR-0021), enforced by the database:
 * append-only, the reviewer stamped from the session, a person required,
 * shared evidence only the employee's own effective share over a verified
 * link, and the employee sees reviews of their own employment only.
 * All data is SYNTHETIC (tests/helpers/fixtures.js).
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext, IDS, seedTwoTenants } from '../helpers/fixtures.js';

let app;
let owner;
const A = { userId: IDS.userA, orgId: IDS.orgA };
const insert = (ctx, extra = {}) => asContext(app, ctx, (c) => c.query(
  `INSERT INTO progression.reviews (organisation_id, employment_id, rule_set_id, path_id, requirement_id, outcome, note, evidence_share_id)
   VALUES ($1, $2, $3, 'l1-to-l2', 'certificate', $4, $5, $6) RETURNING *`,
  [extra.org ?? IDS.orgA, extra.employment ?? IDS.employmentA, IDS.classRuleSet, extra.outcome ?? 'accepted', extra.note ?? null, extra.share ?? null]));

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

describe('progression review integrity', () => {
  test('reviews are append-only and the reviewer is the session user', async () => {
    const row = (await insert(A)).rows[0];
    assert.equal(row.reviewed_by, IDS.userA);
    for (const sql of ["UPDATE progression.reviews SET outcome = 'rejected' WHERE id = $1", 'DELETE FROM progression.reviews WHERE id = $1']) {
      await assert.rejects(asContext(app, A, (c) => c.query(sql, [row.id])), { code: '42501' }, sql);
    }
    await assert.rejects(asContext(app, A, (c) => c.query(
      "INSERT INTO progression.reviews (organisation_id, employment_id, rule_set_id, path_id, requirement_id, outcome, reviewed_by) VALUES ($1, $2, $3, 'p', 'r', 'accepted', $4)",
      [IDS.orgA, IDS.employmentA, IDS.classRuleSet, IDS.userB])), { code: '42501' }, 'the reviewer cannot be supplied');
  });

  test('a person is required, and a non-acceptance needs a note', async () => {
    await assert.rejects(asContext(app, { orgId: IDS.orgA }, (c) => c.query(
      "INSERT INTO progression.reviews (organisation_id, employment_id, rule_set_id, path_id, requirement_id, outcome) VALUES ($1, $2, $3, 'p', 'r', 'accepted')",
      [IDS.orgA, IDS.employmentA, IDS.classRuleSet])), { code: '42501' });
    await assert.rejects(insert(A, { outcome: 'rejected' }), { code: '23514' });
  });

  test('evidence must be this employee\'s own effective share over a verified link', async () => {
    const shareA = (await owner.query('SELECT id FROM personal.evidence_shares WHERE organisation_id = $1', [IDS.orgA])).rows[0].id;
    const shareB = (await owner.query('SELECT id FROM personal.evidence_shares WHERE organisation_id = $1', [IDS.orgB])).rows[0].id;
    assert.ok((await insert(A, { share: shareA })).rows[0].id, "tenant A's employee's share is accepted");
    await assert.rejects(insert(A, { share: shareB }), (e) => ['23503', '23514'].includes(e.code), "another organisation's share is refused");
    // The employee withdraws the share, as they would through the API.
    await asContext(app, { userId: IDS.personA }, (c) => c.query("UPDATE personal.evidence_shares SET revoked_at = now() WHERE id = $1", [shareA]));
    await assert.rejects(insert(A, { share: shareA }), { code: '23514' }, 'a withdrawn share is refused');
  });

  test('the employee sees reviews of their own employment only; another organisation sees none', async () => {
    const mine = (await asContext(app, { userId: IDS.personA }, (c) => c.query('SELECT organisation_id FROM progression.reviews'))).rows;
    assert.ok(mine.length >= 1 && mine.every((r) => r.organisation_id === IDS.orgA));
    const other = (await asContext(app, { userId: IDS.userB, orgId: IDS.orgB }, (c) => c.query('SELECT id FROM progression.reviews WHERE organisation_id = $1', [IDS.orgA]))).rows;
    assert.deepEqual(other, []);
  });
});
