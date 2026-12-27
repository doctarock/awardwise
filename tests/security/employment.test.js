/**
 * Milestone 007 rules enforced by the database (ADR-0014): invitations, the
 * claim → verify workflow, self-access, personal records, evidence shares and
 * change requests. All data is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { withTransaction } from '#platform/db.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext, IDS, seedTwoTenants } from '../helpers/fixtures.js';

const HASH = 'scrypt$1024$8$1$c3ludGhldGlj$c3ludGhldGlj';
const P = {
  claimant: '00000000-0000-4000-8000-0000000000f1',
  hr: '00000000-0000-4000-8000-0000000000f2', // hr_manager of org A who also claims a record
};
const EMP = { second: '30000000-0000-4000-8000-0000000000a2', hrOwn: '30000000-0000-4000-8000-0000000000a3' };

let app;
let owner;
const sha = (s) => createHash('sha256').update(s).digest();
const deniedCode = (p) => p.then(() => null, (e) => e.code);
const q = async (sql, params) => (await owner.query(sql, params)).rows;
const as = (userId, fn, orgId) => asContext(app, { userId, orgId }, fn);
const count = (userId, sql, params, orgId) => as(userId, async (c) => (await c.query(sql, params)).rowCount, orgId);

/** An open invitation for `employeeId` in org A with a known token. */
async function invitation(employeeId, raw, { expired = false } = {}) {
  const [row] = await withTransaction(owner, async (c) => (await c.query(
    `INSERT INTO workforce.invitations (organisation_id, employee_record_id, email, expires_at, token_hash, sent_at, created_at)
     VALUES ($1, $2, 'invitee@example.test', now() + CASE WHEN $4 THEN interval '-1 hour' ELSE interval '14 days' END, $3, now(),
             now() - CASE WHEN $4 THEN interval '2 days' ELSE interval '0' END) RETURNING id`,
    [IDS.orgA, employeeId, sha(raw), expired],
  )).rows, { settings: { 'app.user_id': IDS.userA } });
  return row.id;
}
/** Withdraw open invitations for a record, as org A's owner (the guard stamps who). */
const revokeOpen = (employeeId) => withTransaction(owner, (c) => c.query(
  'UPDATE workforce.invitations SET revoked_at = now() WHERE employee_record_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL', [employeeId]),
{ settings: { 'app.user_id': IDS.userA } });
const accept = (userId, raw) => as(userId, async (c) => (await c.query('SELECT workforce.accept_invitation($1) AS id', [sha(raw)])).rows[0].id);

before(async () => {
  await resetTestDatabase();
  owner = ownerPool();
  app = appPool(4);
  await seedTwoTenants(owner);
  await q(
    `INSERT INTO identity.users (id, email, display_name, password_hash) VALUES
       ($1, 'synthetic-claimant@example.test', 'Synthetic Claimant', $3), ($2, 'synthetic-hr@example.test', 'Synthetic HR', $3)`,
    [P.claimant, P.hr, HASH],
  );
  await q("INSERT INTO tenancy.memberships (organisation_id, user_id, role_key) VALUES ($1, $2, 'hr_manager')", [IDS.orgA, P.hr]);
  await q(
    `INSERT INTO workforce.employee_records (organisation_id, id, given_name, family_name) VALUES
       ($1, $2, 'Synthetic', 'Second'), ($1, $3, 'Synthetic', 'HR-Own')`,
    [IDS.orgA, EMP.second, EMP.hrOwn],
  );
  await q("INSERT INTO workforce.employments (organisation_id, employee_record_id, employment_type, start_date) VALUES ($1, $2, 'part_time', '2026-01-05')", [IDS.orgA, EMP.second]);
});

after(async () => {
  await app.end();
  await owner.end();
});

describe('invitations and claims', () => {
  let linkId;

  test('accepting needs a live token and a signed-in account; it creates a claimed link, an outbox event and an audit event', async () => {
    await invitation(EMP.second, 'tok-expired', { expired: true });
    assert.equal(await accept(P.claimant, 'tok-expired'), null, 'expired');
    await revokeOpen(EMP.second);
    await invitation(EMP.second, 'tok-good');
    assert.equal(await accept(P.claimant, 'tok-unknown'), null, 'unknown');
    assert.equal(await deniedCode(asContext(app, {}, (c) => c.query('SELECT workforce.accept_invitation($1)', [sha('tok-good')]))), '42501', 'no user');
    linkId = await accept(P.claimant, 'tok-good');
    assert.ok(linkId);
    assert.equal(await accept(P.claimant, 'tok-good'), null, 'single use');
    const [link] = await q('SELECT status, user_id, decided_by FROM workforce.employment_links WHERE id = $1', [linkId]);
    assert.deepEqual(link, { status: 'claimed', user_id: P.claimant, decided_by: null });
    assert.equal((await q("SELECT organisation_id FROM platform.outbox_events WHERE event_type = 'workforce.claim_submitted' AND aggregate_id = $1", [linkId]))[0].organisation_id, IDS.orgA);
    assert.equal((await q("SELECT actor_user_id FROM audit.events WHERE action = 'employment_link.claimed' AND target_id = $1", [linkId]))[0].actor_user_id, P.claimant);
  });

  test('an invitation alone grants nothing: the claimant sees the link and the employer\'s name, no records', async () => {
    assert.equal(await count(P.claimant, 'SELECT 1 FROM workforce.employment_links WHERE id = $1', [linkId]), 1);
    assert.equal(await count(P.claimant, 'SELECT 1 FROM tenancy.organisations WHERE id = $1', [IDS.orgA]), 1);
    for (const table of ['workforce.employee_records', 'workforce.employments', 'workforce.invitations', 'workforce.change_requests',
      'tenancy.workplaces', 'tenancy.memberships', 'personal.evidence_shares', 'audit.events', 'audit.row_changes']) {
      assert.equal(await count(P.claimant, `SELECT 1 FROM ${table} WHERE ${table === 'audit.events' ? 'organisation_id IS NOT NULL' : 'true'}`), 0, table);
    }
    // Claiming an organisation context does not help either.
    assert.equal(await count(P.claimant, 'SELECT 1 FROM workforce.employee_records', [], IDS.orgA), 0);
  });

  test('a second claim on the same record is refused while one is open', async () => {
    await revokeOpen(EMP.second);
    await invitation(EMP.second, 'tok-second');
    assert.equal(await deniedCode(accept(P.hr, 'tok-second')), '55000');
  });

  test('the person cannot verify their own claim, nor create or forge links; a non-member cannot decide', async () => {
    assert.equal(await deniedCode(as(P.claimant, (c) => c.query("UPDATE workforce.employment_links SET status = 'verified' WHERE id = $1", [linkId]))), '42501');
    assert.equal(await deniedCode(as(P.claimant, (c) => c.query(
      "INSERT INTO workforce.employment_links (organisation_id, employee_record_id, user_id, status) VALUES ($1, $2, $3, 'claimed')", [IDS.orgA, EMP.hrOwn, P.claimant]))), '42501');
    assert.equal(await deniedCode(as(P.claimant, (c) => c.query('UPDATE workforce.employment_links SET decided_by = $2 WHERE id = $1', [linkId, IDS.userA]))), '42501');
    assert.equal(await count(IDS.userB, "UPDATE workforce.employment_links SET status = 'verified' WHERE id = $1", [linkId], IDS.orgB), 0);
  });

  test('a member who claims their own record cannot verify it; another member can', async () => {
    await revokeOpen(EMP.hrOwn);
    await invitation(EMP.hrOwn, 'tok-hr');
    const hrLink = await accept(P.hr, 'tok-hr');
    assert.equal(await deniedCode(as(P.hr, (c) => c.query("UPDATE workforce.employment_links SET status = 'verified' WHERE id = $1", [hrLink]), IDS.orgA)), '42501');
    assert.equal(await deniedCode(owner.query("UPDATE workforce.employment_links SET status = 'verified', decided_at = now(), decided_by = user_id WHERE id = $1", [hrLink])), '42501',
      'the guard needs a context; the CHECK would refuse self-verification even for the owner');
    assert.equal(await deniedCode(as(IDS.userA, (c) => c.query("UPDATE workforce.employment_links SET status = 'rejected' WHERE id = $1", [hrLink]), IDS.orgA)), '55000', 'a reason is needed');
    await as(IDS.userA, (c) => c.query("UPDATE workforce.employment_links SET status = 'rejected', decision_note = 'SYNTHETIC: wrong person' WHERE id = $1", [hrLink]), IDS.orgA);
    const [l] = await q('SELECT status, decided_by FROM workforce.employment_links WHERE id = $1', [hrLink]);
    assert.deepEqual(l, { status: 'rejected', decided_by: IDS.userA });
    assert.equal(await deniedCode(as(IDS.userA, (c) => c.query("UPDATE workforce.employment_links SET status = 'verified' WHERE id = $1", [hrLink]), IDS.orgA)), '55000', 'terminal');
  });

  test('after verification the person reads their own record and employments, and nothing else', async () => {
    await as(IDS.userA, (c) => c.query("UPDATE workforce.employment_links SET status = 'verified' WHERE id = $1", [linkId]), IDS.orgA);
    assert.deepEqual((await as(P.claimant, (c) => c.query('SELECT id FROM workforce.employee_records'))).rows.map((r) => r.id), [EMP.second]);
    assert.equal(await count(P.claimant, 'SELECT 1 FROM workforce.employments'), 1);
    for (const table of ['tenancy.workplaces', 'tenancy.memberships', 'workforce.invitations', 'audit.row_changes']) {
      assert.equal(await count(P.claimant, `SELECT 1 FROM ${table}`), 0, table);
    }
    assert.equal(await deniedCode(as(P.claimant, (c) => c.query("UPDATE workforce.employee_records SET family_name = 'x' WHERE id = $1", [EMP.second]).then((r) => { if (r.rowCount) throw Object.assign(new Error('updated'), { code: 'UPDATED' }); }))), null, 'no rows updated');
    assert.equal((await q('SELECT family_name FROM workforce.employee_records WHERE id = $1', [EMP.second]))[0].family_name, 'Second');
  });

  test('token hashes are invisible to the app role; the inviter is stamped from the context', async () => {
    assert.equal(await deniedCode(as(IDS.userA, (c) => c.query('SELECT token_hash FROM workforce.invitations'), IDS.orgA)), '42501');
    assert.equal(await deniedCode(as(IDS.userA, (c) => c.query(
      "INSERT INTO workforce.invitations (organisation_id, employee_record_id, email, expires_at, created_by) VALUES ($1, $2, 'x@example.test', now() + interval '1 day', $3)",
      [IDS.orgA, EMP.hrOwn, IDS.userB]), IDS.orgA)), '42501');
    assert.equal(await deniedCode(as(IDS.userA, (c) => c.query(
      "INSERT INTO workforce.invitations (organisation_id, employee_record_id, email, expires_at) VALUES ($1, $2, 'x@example.test', now() + interval '31 days')",
      [IDS.orgA, EMP.hrOwn]), IDS.orgA)), '23514', 'at most 30 days');
  });
});

describe('change requests', () => {
  test('only over your own verified link; the current value is snapshotted by the database, not supplied', async () => {
    const [link] = await q('SELECT id FROM workforce.employment_links WHERE user_id = $1 AND status = $2', [P.claimant, 'verified']);
    assert.equal(await deniedCode(as(P.claimant, (c) => c.query(
      "INSERT INTO workforce.change_requests (organisation_id, link_id, employee_record_id, field, proposed_value, reason, current_value) VALUES ($1, $2, $3, 'family_name', 'X', 'r', 'forged')",
      [IDS.orgA, link.id, EMP.second]))), '42501', 'current_value is not writable');
    assert.equal(await deniedCode(as(P.claimant, (c) => c.query(
      "INSERT INTO workforce.change_requests (organisation_id, link_id, employee_record_id, field, proposed_value, reason) VALUES ($1, $2, $3, 'family_name', 'X', 'r')",
      [IDS.orgA, link.id, IDS.employeeA]))), '42501', 'another record');
    assert.equal(await deniedCode(as(P.hr, (c) => c.query(
      "INSERT INTO workforce.change_requests (organisation_id, link_id, employee_record_id, field, proposed_value, reason) VALUES ($1, $2, $3, 'family_name', 'X', 'r')",
      [IDS.orgA, link.id, EMP.second]))), '42501', 'someone else\'s link');
    const id = (await as(P.claimant, (c) => c.query(
      "INSERT INTO workforce.change_requests (organisation_id, link_id, employee_record_id, field, proposed_value, reason) VALUES ($1, $2, $3, 'family_name', 'Secondly', 'SYNTHETIC: misspelt') RETURNING id",
      [IDS.orgA, link.id, EMP.second]))).rows[0].id;
    const [cr] = await q('SELECT current_value, requested_by, status FROM workforce.change_requests WHERE id = $1', [id]);
    assert.deepEqual(cr, { current_value: 'Second', requested_by: P.claimant, status: 'open' });
    assert.equal(await deniedCode(as(P.claimant, (c) => c.query("UPDATE workforce.change_requests SET status = 'accepted' WHERE id = $1", [id]))), '42501', 'cannot accept your own');
    assert.equal(await count(IDS.userB, "UPDATE workforce.change_requests SET status = 'accepted' WHERE id = $1", [id], IDS.orgB), 0, 'other tenant');
    assert.equal(await deniedCode(as(IDS.userA, (c) => c.query("UPDATE workforce.change_requests SET status = 'declined' WHERE id = $1", [id]), IDS.orgA)), '55000', 'a reason is needed');
    await as(IDS.userA, (c) => c.query("UPDATE workforce.change_requests SET status = 'accepted' WHERE id = $1", [id]), IDS.orgA);
    assert.equal((await q('SELECT resolved_by FROM workforce.change_requests WHERE id = $1', [id]))[0].resolved_by, IDS.userA);
    assert.equal(await deniedCode(as(P.claimant, (c) => c.query("UPDATE workforce.change_requests SET status = 'withdrawn' WHERE id = $1", [id]))), '55000', 'resolved is final');
  });
});

describe('personal records and evidence shares', () => {
  const item = '70000000-0000-4000-8000-0000000000f1';
  let shareId;

  before(async () => {
    await as(P.claimant, (c) => c.query(
      `INSERT INTO personal.evidence_items (id, user_id, description, media_type, byte_size, sha256, storage_key)
       VALUES ($1, $2, 'SYNTHETIC licence', 'text/plain', 5, repeat('b', 64), $3)`, [item, P.claimant, `evidence/${P.claimant}/${item}`]));
  });

  test('personal records are the owner\'s alone; nobody can create them for someone else', async () => {
    assert.equal(await deniedCode(as(P.hr, (c) => c.query("INSERT INTO personal.qualifications (user_id, title) VALUES ($1, 'x')", [P.claimant]))), '42501');
    await as(P.claimant, (c) => c.query("INSERT INTO personal.qualifications (user_id, title) VALUES ($1, 'SYNTHETIC Cert III')", [P.claimant]));
    assert.equal(await count(P.hr, 'SELECT 1 FROM personal.qualifications'), 0);
    assert.equal(await count(IDS.userA, 'SELECT 1 FROM personal.evidence_items WHERE id = $1', [item], IDS.orgA), 0, 'not shared yet');
    assert.equal(await count(P.claimant, 'SELECT 1 FROM personal.evidence_items WHERE id = $1', [item]), 1);
  });

  test('sharing needs your own current item and your own verified link', async () => {
    const [link] = await q('SELECT id FROM workforce.employment_links WHERE user_id = $1 AND status = $2', [P.claimant, 'verified']);
    assert.equal(await deniedCode(as(P.hr, (c) => c.query('INSERT INTO personal.evidence_shares (organisation_id, evidence_item_id, link_id) VALUES ($1, $2, $3)', [IDS.orgA, item, link.id]))), '42501');
    const [rejected] = await q("SELECT id FROM workforce.employment_links WHERE user_id = $1 AND status = 'rejected'", [P.hr]);
    const hrItem = '70000000-0000-4000-8000-0000000000f2';
    await as(P.hr, (c) => c.query(`INSERT INTO personal.evidence_items (id, user_id, description, media_type, byte_size, sha256, storage_key)
      VALUES ($1, $2, 'x', 'text/plain', 1, repeat('c', 64), $3)`, [hrItem, P.hr, `evidence/${P.hr}/${hrItem}`]));
    assert.equal(await deniedCode(as(P.hr, (c) => c.query('INSERT INTO personal.evidence_shares (organisation_id, evidence_item_id, link_id) VALUES ($1, $2, $3)', [IDS.orgA, hrItem, rejected.id]))), '42501', 'rejected link');
    shareId = (await as(P.claimant, (c) => c.query('INSERT INTO personal.evidence_shares (organisation_id, evidence_item_id, link_id) VALUES ($1, $2, $3) RETURNING id', [IDS.orgA, item, link.id]))).rows[0].id;
    assert.equal(await count(IDS.userA, 'SELECT 1 FROM personal.evidence_items WHERE id = $1', [item], IDS.orgA), 1, 'shared: visible');
    assert.equal(await count(IDS.userB, 'SELECT 1 FROM personal.evidence_items WHERE id = $1', [item], IDS.orgB), 0, 'other tenant: never');
    assert.equal(await count(IDS.userA, 'UPDATE personal.evidence_items SET description = $2 WHERE id = $1', [item, 'x'], IDS.orgA), 0, 'employer cannot change it');
    assert.equal(await count(IDS.userA, 'UPDATE personal.evidence_shares SET revoked_at = now() WHERE id = $1', [shareId], IDS.orgA), 0, 'employer cannot touch the share');
  });

  test('archiving the item hides it at once', async () => {
    await as(P.claimant, (c) => c.query('UPDATE personal.evidence_items SET archived_at = now() WHERE id = $1', [item]));
    assert.equal(await count(IDS.userA, 'SELECT 1 FROM personal.evidence_items WHERE id = $1', [item], IDS.orgA), 0);
    await as(P.claimant, (c) => c.query('UPDATE personal.evidence_items SET archived_at = NULL WHERE id = $1', [item]));
    assert.equal(await count(IDS.userA, 'SELECT 1 FROM personal.evidence_items WHERE id = $1', [item], IDS.orgA), 1);
  });

  test('leaving the employer ends their access, and keeps every personal record', async () => {
    const [link] = await q('SELECT id FROM workforce.employment_links WHERE user_id = $1 AND status = $2', [P.claimant, 'verified']);
    assert.equal(await deniedCode(as(IDS.userA, (c) => c.query("UPDATE workforce.employment_links SET status = 'ended' WHERE id = $1", [link.id]), IDS.orgA)), '55000', 'an employer must say why');
    await as(P.claimant, (c) => c.query("UPDATE workforce.employment_links SET status = 'ended' WHERE id = $1", [link.id]));
    assert.equal(await count(IDS.userA, 'SELECT 1 FROM personal.evidence_items WHERE id = $1', [item], IDS.orgA), 0, 'the employer no longer sees shared evidence');
    assert.equal(await count(P.claimant, 'SELECT 1 FROM workforce.employee_records'), 0, 'the person no longer sees the employer record');
    assert.equal(await count(P.claimant, 'SELECT 1 FROM personal.evidence_items'), 1, 'evidence kept');
    assert.equal(await count(P.claimant, 'SELECT 1 FROM personal.qualifications'), 1, 'qualifications kept');
    assert.equal(await count(P.claimant, 'SELECT 1 FROM tenancy.organisations WHERE id = $1', [IDS.orgA]), 1, 'the past employer is still named');
    assert.equal(await count(IDS.userA, 'SELECT 1 FROM workforce.employee_records WHERE id = $1', [EMP.second], IDS.orgA), 1, 'the employer keeps its records');
    assert.equal(await deniedCode(as(P.claimant, (c) => c.query("UPDATE workforce.employment_links SET status = 'verified' WHERE id = $1", [link.id]))), '55000', 'ended is final');
  });

  test('nothing personal or about links can be deleted by the application', async () => {
    for (const table of ['personal.qualifications', 'personal.evidence_items', 'personal.evidence_shares', 'workforce.employment_links', 'workforce.change_requests', 'workforce.invitations']) {
      assert.equal(await deniedCode(as(P.claimant, (c) => c.query(`DELETE FROM ${table}`))), '42501', table);
    }
  });
});

describe('encrypted evidence files (ADR-0034)', () => {
  const person = IDS.personA;
  const KID = 'ab12cd34ef56ab78';
  const STORED = 'f'.repeat(64);
  const insert = (id, extra = {}) => as(person, (c) => c.query(
    `INSERT INTO personal.evidence_items (id, user_id, description, media_type, byte_size, sha256, storage_key, key_id, stored_sha256)
     VALUES ($1, $2, 'SYNTHETIC encrypted', 'text/plain', 5, repeat('d', 64), $3, $4, $5)`,
    [id, person, extra.storageKey ?? `evidence/${person}/${id}${extra.keyId === null ? '' : `.${extra.keyId ?? KID}`}`,
      extra.keyId === undefined ? KID : extra.keyId, extra.stored === undefined ? STORED : extra.stored],
  ));

  test('the stored name, the key and the stored hash go together, and name the owner and item', async () => {
    await insert('70000000-0000-4000-8000-0000000000e1');
    assert.equal(await deniedCode(insert('70000000-0000-4000-8000-0000000000e2', { stored: null })), '23514', 'key without stored hash');
    assert.equal(await deniedCode(insert('70000000-0000-4000-8000-0000000000e3', { keyId: null })), '23514', 'stored hash without key');
    assert.equal(await deniedCode(insert('70000000-0000-4000-8000-0000000000e4', {
      storageKey: `evidence/${person}/70000000-0000-4000-8000-0000000000e1.${KID}`,
    })), '23514', 'another item\'s name');
    assert.equal(await deniedCode(insert('70000000-0000-4000-8000-0000000000e5', {
      storageKey: `evidence/${person}/70000000-0000-4000-8000-0000000000e5`,
    })), '23514', 'an encrypted file under the plain name');
  });

  test('only the schema owner can move a file to ciphertext under another key; nothing describing it changes', async () => {
    const id = '70000000-0000-4000-8000-0000000000e1';
    assert.equal(await deniedCode(as(person, (c) => c.query('UPDATE personal.evidence_items SET key_id = NULL WHERE id = $1', [id]))), '42501', 'not the application');
    const update = (set, params = []) => deniedCode(owner.query(`UPDATE personal.evidence_items SET ${set} WHERE id = $1`, [id, ...params]));
    assert.equal(await update("sha256 = repeat('e', 64)"), '55000', 'what was uploaded never changes');
    assert.equal(await update('byte_size = 6'), '55000');
    assert.equal(await update("stored_sha256 = repeat('0', 64)"), '55000', 'a new object needs a new key');
    assert.equal(await update('storage_key = $2, key_id = NULL, stored_sha256 = NULL', [`evidence/${person}/${id}`]), '55000', 'never back to plain');
    const next = '0123456789abcdef';
    assert.equal(await update('storage_key = $2, key_id = $3, stored_sha256 = $4', [`evidence/${person}/${id}.${next}`, next, '1'.repeat(64)]), null);
  });
});
