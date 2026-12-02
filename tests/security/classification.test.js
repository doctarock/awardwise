/**
 * Classification decisions (Milestone 008, ADR-0018), enforced by the
 * database: only a signed-in person decides, the decider is stamped by the
 * database, decisions and AI suggestions are append-only, a request's facts
 * and assessment cannot change, a request is closed only by a decision, and
 * system roles (and therefore any automated process) cannot decide.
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

async function newRequest(assessment = { candidates: [{ classificationKey: 'level-1', outcome: 'meets' }, { classificationKey: 'level-2', outcome: 'possible' }], ambiguous: false }) {
  return asContext(app, A, async (c) => (await c.query(
    `INSERT INTO classification.requests (organisation_id, employment_id, instrument_id, as_at, rule_set_id, kb_version_id, facts, assessment)
     VALUES ($1, $2, $3, '2026-08-01', $4, $5, '{}'::jsonb, $6::jsonb) RETURNING id`,
    [IDS.orgA, IDS.employmentA, IDS.classInstrument, IDS.classRuleSet, IDS.classVersion, JSON.stringify(assessment)])).rows[0].id);
}
const decide = (ctx, requestId, outcome, key = null, reason = null, extra = '') => asContext(app, ctx, (c) => c.query(
  `INSERT INTO classification.decisions (organisation_id, request_id, outcome, classification_key, effective_from, reason${extra ? ', decided_by' : ''})
   VALUES ($1, $2, $3, $4, $5, $6${extra ? ', $7' : ''}) RETURNING *`,
  [IDS.orgA, requestId, outcome, key, key ? '2026-08-01' : null, reason, ...(extra ? [extra] : [])]));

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

describe('classification decisions are human, stamped and append-only', () => {
  test('a decision needs a signed-in person; the decider cannot be supplied', async () => {
    const id = await newRequest();
    await assert.rejects(decide({ orgId: IDS.orgA }, id, 'needs_evidence', null, 'x'), { code: '42501' }, 'no user in context');
    const { rows } = await decide(A, id, 'needs_evidence', null, 'SYNTHETIC', IDS.userB);
    assert.equal(rows[0].decided_by, IDS.userA, 'decided_by comes from the session, not the statement');
  });

  test('only an assessed classification can be confirmed, and one not met needs a reason', async () => {
    const id = await newRequest();
    await assert.rejects(decide(A, id, 'confirmed', 'level-9'), { code: '23514' });
    await assert.rejects(decide(A, id, 'confirmed', 'level-2'), { code: '23514' }, 'level-2 was only possible');
    await decide(A, id, 'confirmed', 'level-2', 'SYNTHETIC: evidence seen');
    const r = (await owner.query('SELECT status, closed_at FROM classification.requests WHERE id = $1', [id])).rows[0];
    assert.equal(r.status, 'confirmed');
    assert.ok(r.closed_at);
    await assert.rejects(decide(A, id, 'rejected', null, 'again'), { code: '55000' }, 'a closed request takes no more decisions');
  });

  test('decisions and AI suggestions cannot be changed or deleted', async () => {
    await asContext(app, A, async (c) => {
      for (const sql of [
        "UPDATE classification.decisions SET outcome = 'confirmed' WHERE organisation_id = $1",
        'DELETE FROM classification.decisions WHERE organisation_id = $1',
        "UPDATE classification.ai_suggestions SET classification_key = 'level-2' WHERE organisation_id = $1",
        'DELETE FROM classification.ai_suggestions WHERE organisation_id = $1',
        'DELETE FROM classification.requests WHERE organisation_id = $1',
      ]) {
        await c.query('SAVEPOINT s');
        await assert.rejects(c.query(sql, [IDS.orgA]), { code: '42501' }, sql);
        await c.query('ROLLBACK TO SAVEPOINT s');
      }
    });
  });

  test('a request\'s facts and assessment are fixed; it is confirmed or rejected only by a decision', async () => {
    const id = await newRequest();
    await assert.rejects(asContext(app, A, (c) => c.query("UPDATE classification.requests SET status = 'confirmed' WHERE id = $1", [id])), { code: '42501' });
    await assert.rejects(owner.query("UPDATE classification.requests SET assessment = '{}'::jsonb WHERE id = $1", [id]), { code: '55000' }, 'even for the owner');
    await asContext(app, A, (c) => c.query("UPDATE classification.requests SET status = 'withdrawn' WHERE id = $1", [id]));
    assert.equal((await owner.query('SELECT status FROM classification.requests WHERE id = $1', [id])).rows[0].status, 'withdrawn');
  });

  test('an AI suggestion is always labelled as one and records who asked', async () => {
    await assert.rejects(asContext(app, A, (c) => c.query(
      "INSERT INTO classification.ai_suggestions (organisation_id, request_id, label, provider, model, classification_key, rationale, cited_clauses) VALUES ($1, $2, 'decision', 'p', 'm', 'level-1', 'x', ARRAY['14'])",
      [IDS.orgA, IDS.classRequestA])), { code: '23514' });
    await assert.rejects(asContext(app, { orgId: IDS.orgA }, (c) => c.query(
      "INSERT INTO classification.ai_suggestions (organisation_id, request_id, provider, model, classification_key, rationale, cited_clauses) VALUES ($1, $2, 'p', 'm', 'level-1', 'x', ARRAY['14'])",
      [IDS.orgA, IDS.classRequestA])), { code: '42501' }, 'an automated process without a person cannot store one');
  });

  test('system roles cannot read or decide classifications', async () => {
    for (const role of ['awardwise_ingest', 'awardwise_notify']) {
      await assert.rejects(withTransaction(app, async (c) => {
        await c.query(`SET LOCAL ROLE ${role}`);
        await c.query("INSERT INTO classification.decisions (organisation_id, request_id, outcome, reason) VALUES ($1, $2, 'rejected', 'x')", [IDS.orgA, IDS.classRequestA]);
      }, { settings: { 'app.user_id': IDS.userA, 'app.organisation_id': IDS.orgA } }), { code: '42501' }, role);
    }
  });
});
