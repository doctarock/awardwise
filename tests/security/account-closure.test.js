/**
 * What the database allows around closing an account (ADR-0029). SYNTHETIC data.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { PermanentJobError } from '#platform/jobs.js';
import { withTransaction } from '#platform/db.js';
import { createPersonalModule, DELETE_FILES_JOB } from '#personal/module.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext, IDS, seedTwoTenants } from '../helpers/fixtures.js';

let app;
let owner;
const codeOf = (p) => p.then(() => null, (e) => e.code);
const as = (userId, sql, params) => asContext(app, { userId }, (c) => c.query(sql, params));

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

test('closing needs a user context and acts only on that user', async () => {
  assert.equal(await codeOf(app.query('SELECT identity.close_account()')), '42501');
  assert.deepEqual((await app.query('SELECT * FROM identity.account_closure_organisations()')).rows, []);
  const others = async () => (await owner.query('SELECT id, status, email FROM identity.users WHERE id <> $1 ORDER BY id', [IDS.userOutsider])).rows;
  const beforeClosing = await others();
  await withTransaction(app, (c) => c.query('SELECT identity.close_account()'), { settings: { 'app.user_id': IDS.userOutsider } });
  assert.equal((await owner.query('SELECT status FROM identity.users WHERE id = $1', [IDS.userOutsider])).rows[0].status, 'closed');
  assert.deepEqual(await others(), beforeClosing);
  assert.equal(await codeOf(as(IDS.userOutsider, 'SELECT identity.close_account()')), '42501', 'only once');
});

test('the preview answers only for the caller\'s own organisations', async () => {
  const { rows } = await as(IDS.userA, 'SELECT organisation_id, outcome FROM identity.account_closure_organisations()');
  assert.deepEqual(rows, [{ organisation_id: IDS.orgA, outcome: 'needs_owner' }]);
});

test('the application cannot close, reopen or erase by writing to the tables itself', async () => {
  for (const sql of [
    "UPDATE identity.users SET status = 'closed', closed_at = now()",
    "UPDATE identity.users SET status = 'active', closed_at = NULL",
    "UPDATE identity.users SET email = 'x@example.test'",
    'DELETE FROM personal.evidence_items',
    'DELETE FROM personal.qualifications',
    'DELETE FROM identity.sessions',
    'UPDATE personal.evidence_shares SET evidence_item_id = NULL',
    'UPDATE audit.events SET ip_address = NULL',
  ]) assert.equal(await codeOf(as(IDS.userA, sql)), '42501', sql);
});

test('links must be ended first, so that the employer is told', async () => {
  assert.equal(await codeOf(as(IDS.personA, 'SELECT identity.close_account()')), '55000');
});

test('nothing personal can be added to a closed account', async () => {
  assert.equal(await codeOf(as(IDS.userOutsider, "INSERT INTO personal.qualifications (user_id, title) VALUES ($1, 'SYNTHETIC')", [IDS.userOutsider])), '55000');
});

test('the file job refuses an account that is not closed', async () => {
  let deleted = 0;
  const run = createPersonalModule({ storage: { deletePrefix: async () => { deleted += 1; } } }).jobHandlers[DELETE_FILES_JOB];
  const log = { info() {} };
  await assert.rejects(run({ job: { payload: { userId: IDS.userA } }, pool: app, log }), PermanentJobError);
  await assert.rejects(run({ job: { payload: { userId: '../..' } }, pool: app, log }), PermanentJobError);
  assert.equal(deleted, 0);
  await run({ job: { payload: { userId: IDS.userOutsider } }, pool: app, log });
  assert.equal(deleted, 1);
});
