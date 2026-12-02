/**
 * Investigations (ADR-0019), enforced by the database: only the system role
 * writes cases and runs, a finished run never changes, the system role reads
 * only what the compilers need (published material, validated drafts) and
 * writes nothing else, employees see only their own employment's cases over a
 * verified link, and the app role does not inherit the system role.
 * All data is SYNTHETIC (tests/helpers/fixtures.js).
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { withTransaction } from '#platform/db.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext, IDS, seedTwoTenants } from '../helpers/fixtures.js';

let app;
let owner;
const asRole = (fn) => withTransaction(app, async (c) => {
  await c.query('SET LOCAL ROLE awardwise_investigate');
  return fn(c);
});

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

describe('investigation integrity', () => {
  test('the app role reads but never writes investigations, even in its own organisation', async () => {
    await asContext(app, { userId: IDS.userA, orgId: IDS.orgA }, async (c) => {
      assert.equal((await c.query('SELECT id FROM investigation.cases')).rows.length, 1);
      for (const sql of [
        "INSERT INTO investigation.cases (organisation_id, employment_id, kind, subject, title, raised_by_role) VALUES ($1, $2, 'progression', 'x', 'x', 'system')",
        "UPDATE investigation.runs SET conclusion_state = 'supported' WHERE organisation_id = $1",
        'DELETE FROM investigation.runs WHERE organisation_id = $1',
      ]) {
        await c.query('SAVEPOINT s');
        await assert.rejects(c.query(sql, sql.startsWith('INSERT') ? [IDS.orgA, IDS.employmentA] : [IDS.orgA]), { code: '42501' }, sql);
        await c.query('ROLLBACK TO SAVEPOINT s');
      }
    });
  });

  test('the app role may assume the system role but does not inherit it', async () => {
    const { rows } = await owner.query(
      "SELECT m.inherit_option, m.set_option FROM pg_auth_members m WHERE m.roleid = 'awardwise_investigate'::regrole AND m.member = 'awardwise_app'::regrole");
    assert.deepEqual(rows, [{ inherit_option: false, set_option: true }]);
    const r = (await owner.query("SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'awardwise_investigate'")).rows[0];
    assert.deepEqual(r, { rolcanlogin: false, rolsuper: false, rolbypassrls: false });
  });

  test('a finished run never changes, even for the system role and the owner', async () => {
    await assert.rejects(asRole((c) => c.query("UPDATE investigation.runs SET conclusion_state = 'supported' WHERE id = $1", [IDS.investigationRunA])), { code: '55000' });
    await assert.rejects(owner.query("UPDATE investigation.runs SET result = '{}'::jsonb WHERE id = $1", [IDS.investigationRunA]), { code: '55000' });
  });

  test('a run\'s input cannot change once recorded, even while it is pending', async () => {
    const id = await asRole(async (c) => (await c.query(
      "INSERT INTO investigation.runs (organisation_id, case_id, trigger, input, input_sha256) VALUES ($1, $2, 'employer_request', '{}'::jsonb, repeat('c', 64)) RETURNING id",
      [IDS.orgA, IDS.investigationCaseA])).rows[0].id);
    await assert.rejects(asRole((c) => c.query("UPDATE investigation.runs SET input = '{\"x\":1}'::jsonb WHERE id = $1", [id])), { code: '55000' });
    await asRole((c) => c.query("UPDATE investigation.runs SET status = 'submitted', service_job_id = 'j' WHERE id = $1", [id]));
  });

  test('the system role writes nothing outside investigations', async () => {
    for (const sql of [
      "UPDATE workforce.employments SET employment_type = 'casual' WHERE id = $1",
      "INSERT INTO classification.decisions (organisation_id, request_id, outcome, reason) VALUES ($1, $1, 'rejected', 'x')",
      "UPDATE kb.instruments SET title = 'x' WHERE id = $1",
    ]) {
      await assert.rejects(asRole((c) => c.query(sql, [IDS.employmentA])), { code: '42501' }, sql);
    }
  });

  test('the system role sees published material only: never drafts, never unvalidated extractions', async () => {
    // The fixtures hold a DRAFT version and a DRAFT rule set.
    const seen = await asRole(async (c) => ({
      versions: (await c.query('SELECT id FROM kb.instrument_versions WHERE id = $1', [IDS.classVersion])).rows.length,
      ruleSets: (await c.query('SELECT id FROM kb.rule_sets WHERE id = $1', [IDS.classRuleSet])).rows.length,
    }));
    assert.deepEqual(seen, { versions: 0, ruleSets: 0 });
    // An extraction that has not passed validation (pending) is invisible; drafts count only once validated.
    const doc = (await owner.query("SELECT id FROM kb.source_documents WHERE storage_key = 'sha256/cc/cc/x'")).rows[0].id;
    const pending = await withTransaction(owner, async (c) => (await c.query("INSERT INTO ingest.extractions (document_id, parser, trigger) VALUES ($1, 'awardwise_content_json', 'manual') RETURNING id", [doc])).rows[0].id, { settings: { 'app.user_id': IDS.userA } });
    assert.equal((await asRole((c) => c.query('SELECT id FROM ingest.extractions WHERE id = $1', [pending]))).rows.length, 0);
    await assert.rejects(asRole((c) => c.query('SELECT contact_email FROM workforce.employee_records LIMIT 1')), { code: '42501' }, 'no personal details');
    await assert.rejects(asRole((c) => c.query('SELECT email FROM identity.users LIMIT 1')), { code: '42501' });
  });

  test('an employee sees cases about their own employment over a verified link, and nothing once it ends', async () => {
    const seen = async (userId) => (await asContext(app, { userId }, (c) => c.query('SELECT id FROM investigation.cases'))).rows.map((r) => r.id);
    assert.deepEqual(await seen(IDS.personA), [IDS.investigationCaseA]);
    assert.deepEqual(await seen(IDS.personB), [IDS.investigationCaseB]);
    assert.deepEqual(await seen(IDS.userOutsider), []);
    const runs = (await asContext(app, { userId: IDS.personA }, (c) => c.query('SELECT case_id FROM investigation.runs'))).rows;
    assert.ok(runs.length >= 1 && runs.every((r) => r.case_id === IDS.investigationCaseA), 'only runs of their own case');
    // The employee leaves (as they would through the API).
    await asContext(app, { userId: IDS.personA }, (c) => c.query("UPDATE workforce.employment_links SET status = 'ended' WHERE id = $1", [IDS.linkA]));
    assert.deepEqual(await seen(IDS.personA), [], 'an ended link no longer gives access');
  });
});
