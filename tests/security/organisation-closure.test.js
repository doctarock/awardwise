/**
 * Closing an organisation (ADR-0035), enforced by the database: only an
 * active owner closes or reopens it, its context ends at once, and employees
 * cannot raise anything new with it. All data is SYNTHETIC.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext, IDS, seedTwoTenants } from '../helpers/fixtures.js';

let app;
let owner;
const deniedCode = (p) => p.then(() => null, (e) => e.code);
const as = (userId, fn, orgId) => asContext(app, { userId, orgId }, fn);
const close = (userId, orgId) => as(userId, (c) => c.query('SELECT tenancy.close_organisation($1)', [orgId]));
const reopen = (userId, orgId) => as(userId, (c) => c.query('SELECT tenancy.reopen_organisation($1)', [orgId]));

before(async () => {
  await resetTestDatabase();
  owner = ownerPool();
  app = appPool(4);
  await seedTwoTenants(owner);
  // A second member of org A who is not an owner.
  await owner.query("INSERT INTO tenancy.memberships (organisation_id, user_id, role_key) VALUES ($1, $2, 'admin')", [IDS.orgA, IDS.userOutsider]);
});
after(async () => {
  await app.end();
  await owner.end();
});

test('only an active owner of that organisation can close it', async () => {
  assert.equal(await deniedCode(close(IDS.userOutsider, IDS.orgA)), '42501', 'an admin');
  assert.equal(await deniedCode(close(IDS.userB, IDS.orgA)), '42501', 'another organisation\'s owner');
  assert.equal(await deniedCode(close(IDS.personA, IDS.orgA)), '42501', 'a linked employee');
  assert.equal(await deniedCode(close(null, IDS.orgA)), '42501', 'nobody');
  assert.equal(await deniedCode(close(IDS.userSuspended, IDS.orgA)), '42501', 'a suspended member');
  await close(IDS.userA, IDS.orgA);
  assert.equal(await deniedCode(close(IDS.userA, IDS.orgA)), '55000', 'already closed');
});

test('a closed organisation is nobody\'s context: its members see nothing', async () => {
  const seen = await as(IDS.userA, async (c) => ({
    context: (await c.query('SELECT app.current_organisation_id() AS id')).rows[0].id,
    employees: (await c.query('SELECT 1 FROM workforce.employee_records')).rowCount,
    payLines: (await c.query('SELECT 1 FROM payroll.pay_lines')).rowCount,
  }), IDS.orgA);
  assert.deepEqual(seen, { context: null, employees: 0, payLines: 0 });
});

test('employees can still read what they could, but raise nothing new', async () => {
  const visible = await as(IDS.personA, async (c) => (await c.query('SELECT 1 FROM workforce.employee_records WHERE id = $1', [IDS.employeeA])).rowCount);
  assert.equal(visible, 1, 'their own record');
  const raise = (sql, params) => deniedCode(as(IDS.personA, (c) => c.query(sql, params)));
  assert.equal(await raise(
    "INSERT INTO workforce.change_requests (organisation_id, link_id, employee_record_id, field, proposed_value, reason) VALUES ($1, $2, $3, 'preferred_name', 'Syn', 'SYNTHETIC')",
    [IDS.orgA, IDS.linkA, IDS.employeeA],
  ), '55000', 'a correction');
  assert.equal(await raise(
    "INSERT INTO workforce.disputes (organisation_id, link_id, employee_record_id, subject, statement) VALUES ($1, $2, $3, 'pay', 'SYNTHETIC')",
    [IDS.orgA, IDS.linkA, IDS.employeeA],
  ), '55000', 'a dispute');
  const item = '70000000-0000-4000-8000-0000000000c1';
  await as(IDS.personA, (c) => c.query(
    "INSERT INTO personal.evidence_items (id, user_id, description, media_type, byte_size, sha256, storage_key) VALUES ($1, $2, 'SYNTHETIC', 'text/plain', 1, repeat('a', 64), $3)",
    [item, IDS.personA, `evidence/${IDS.personA}/${item}`],
  ));
  assert.equal(await raise('INSERT INTO personal.evidence_shares (organisation_id, evidence_item_id, link_id) VALUES ($1, $2, $3)', [IDS.orgA, item, IDS.linkA]), '55000', 'sharing evidence');
});

test('the dates are the database\'s, and only an owner reopens it', async () => {
  await owner.query("UPDATE tenancy.organisations SET delete_after = now() + interval '1 year', closed_by = NULL WHERE id = $1", [IDS.orgA]);
  const [o] = (await owner.query('SELECT closed_by, delete_after - closed_at AS kept FROM tenancy.organisations WHERE id = $1', [IDS.orgA])).rows;
  assert.equal(o.closed_by, IDS.userA, 'who closed it is kept');
  assert.equal(o.kept.days, 30, 'and the date it is deleted');
  assert.equal(await deniedCode(reopen(IDS.userOutsider, IDS.orgA)), '42501');
  assert.equal(await deniedCode(reopen(IDS.userB, IDS.orgA)), '42501');
  assert.equal(await deniedCode(reopen(IDS.userA, IDS.orgB)), '42501', 'not theirs');
  assert.equal(await deniedCode(reopen(IDS.userB, IDS.orgB)), '55000', 'not closed');
  await reopen(IDS.userA, IDS.orgA);
  const [after] = (await owner.query('SELECT status, closed_at, delete_after FROM tenancy.organisations WHERE id = $1', [IDS.orgA])).rows;
  assert.deepEqual(after, { status: 'active', closed_at: null, delete_after: null });
});
