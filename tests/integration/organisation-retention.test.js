/**
 * Deleting an organisation and the 7-year limit (ADR-0035), in the database.
 * The fixtures fill every organisation table, so a new table that is not
 * deleted fails here. All data is SYNTHETIC.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { withTransaction } from '#platform/db.js';
import { applyRecordRetention, createRetentionModule } from '#platform/retention.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext, IDS, seedTwoTenants } from '../helpers/fixtures.js';
import { exportOrganisation } from '#organisations/closure.js';

let owner;
let app;
const q = async (sql, params = []) => (await owner.query(sql, params)).rows;
const retention = (batch) => app.query('SELECT tenancy.apply_record_retention($1) AS r', [batch]).then((r) => r.rows[0].r);

/** Rows per table that belong to `orgId`, for every table with an organisation column. */
async function rowsOf(orgId) {
  const tables = await q(`SELECT format('%I.%I', c.table_schema, c.table_name) AS t
    FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
   WHERE c.column_name = 'organisation_id' AND t.table_type = 'BASE TABLE' AND c.table_schema NOT IN ('pg_catalog', 'information_schema')
   ORDER BY 1`);
  const out = {};
  for (const { t } of tables) out[t] = (await q(`SELECT count(*)::int AS n FROM ${t} WHERE organisation_id = $1`, [orgId]))[0].n;
  out['tenancy.organisations'] = (await q('SELECT count(*)::int AS n FROM tenancy.organisations WHERE id = $1', [orgId]))[0].n;
  return out;
}

/** Tables with any row whose text contains `text`. */
async function tablesContaining(text) {
  const tables = await q("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1");
  const found = [];
  for (const { t } of tables) {
    if ((await q(`SELECT count(*)::int AS n FROM ${t} x WHERE strpos(x::text, $1) > 0`, [text]))[0].n) found.push(t);
  }
  return found;
}

before(async () => {
  await resetTestDatabase();
  owner = ownerPool();
  app = appPool(2);
  await seedTwoTenants(owner);
});
after(async () => {
  await app.end();
  await owner.end();
});

test('every fixture table has rows, so the checks below cover them all', async () => {
  const counts = await rowsOf(IDS.orgA);
  const empty = Object.entries(counts).filter(([t, n]) => n === 0 && !['platform.jobs', 'platform.outbox_events'].includes(t)).map(([t]) => t);
  assert.deepEqual(empty, [], 'a new organisation table needs a fixture row');
});

test('the owner\'s download holds every organisation table, and the payroll uploads as received', async () => {
  const out = await asContext(app, { userId: IDS.userA, orgId: IDS.orgA }, (c) => exportOrganisation(c, IDS.orgA, { keys: null }));
  const empty = Object.entries(out.tables).filter(([, rows]) => rows.length === 0).map(([t]) => t);
  assert.deepEqual(empty, [], 'every table the fixtures fill is in it');
  const stored = await q('SELECT id, body FROM payroll.raw_payloads WHERE organisation_id = $1 ORDER BY id', [IDS.orgA]);
  for (const p of stored) {
    const row = out.tables['payroll.raw_payloads'].find((x) => x.id === p.id);
    assert.deepEqual(Buffer.from(row.body_base64, 'base64'), p.body);
    assert.ok(!('body' in row) && !('body_ciphertext' in row));
  }
  assert.ok(out.tables['workforce.invitations'].every((i) => !('token_hash' in i)));
  assert.ok(out.tables['workforce.employee_records'].every((e) => e.organisation_id === IDS.orgA), 'only its own records');
});

test('deleting an organisation removes every record it holds and their history, and nothing of anyone else', async () => {
  const otherBefore = await rowsOf(IDS.orgB);
  await withTransaction(owner, (c) => c.query('SELECT tenancy.delete_organisation($1)', [IDS.orgA]));
  const left = Object.entries(await rowsOf(IDS.orgA)).filter(([t, n]) => n > 0 && t !== 'audit.events');
  assert.deepEqual(left, [], 'nothing of the organisation is left but its audit events');
  assert.deepEqual(await tablesContaining('SYNTHETIC Org A'), [], 'not even its name');
  assert.deepEqual(await rowsOf(IDS.orgB), otherBefore, 'another organisation is untouched');
  const [event] = await q("SELECT details FROM audit.events WHERE organisation_id = $1 AND action = 'organisation.deleted'", [IDS.orgA]);
  assert.deepEqual(event.details, { employeeRecords: 1, payRuns: 1, members: 2 });
  // The person who claimed the record keeps their account and their own records.
  assert.equal((await q('SELECT status FROM identity.users WHERE id = $1', [IDS.personA]))[0].status, 'active');
});

test('a closed account keeps its name only while an organisation it belonged to exists', async () => {
  // userB is closed by hand here; only org B (and the closed org's owner, userA) remain.
  await q("UPDATE identity.users SET status = 'closed', closed_at = now() WHERE id = $1", [IDS.userB]);
  await withTransaction(owner, (c) => c.query('SELECT tenancy.delete_organisation($1)', [IDS.orgB]));
  assert.equal((await q('SELECT display_name FROM identity.users WHERE id = $1', [IDS.userB]))[0].display_name, 'Closed account');
  assert.notEqual((await q('SELECT display_name FROM identity.users WHERE id = $1', [IDS.userA]))[0].display_name, 'Closed account', 'an active account keeps its name');
});

test('a closed organisation is deleted only once its date has passed, and cannot be reopened after it', async () => {
  const [org] = await q("SELECT closed_at, delete_after FROM tenancy.organisations WHERE id = $1", [IDS.orgClosed]);
  assert.ok(org.closed_at, 'closing records when');
  assert.equal(Math.round((org.delete_after - org.closed_at) / 86_400_000), 30);
  let r = await retention(100);
  assert.equal(r.organisations, 0, 'not yet');
  await q("UPDATE tenancy.organisations SET closed_at = now() - interval '31 days', delete_after = now() - interval '1 day' WHERE id = $1", [IDS.orgClosed]);
  const [kept] = await q('SELECT delete_after FROM tenancy.organisations WHERE id = $1', [IDS.orgClosed]);
  assert.ok(kept.delete_after > new Date(), 'the dates cannot be moved by hand either');
  // Only the trigger sets them; the test moves time by setting them as the schema owner without it.
  await withTransaction(owner, async (c) => {
    await c.query('ALTER TABLE tenancy.organisations DISABLE TRIGGER organisations_status_guard');
    await c.query("UPDATE tenancy.organisations SET delete_after = now() - interval '1 day' WHERE id = $1", [IDS.orgClosed]);
    await c.query('ALTER TABLE tenancy.organisations ENABLE TRIGGER organisations_status_guard');
  });
  await assert.rejects(q("UPDATE tenancy.organisations SET status = 'active' WHERE id = $1", [IDS.orgClosed]), /past its deletion date/);
  // The worker's retention task does it.
  const [task] = createRetentionModule().periodicTasks;
  const logged = [];
  await task.run({ pool: app, log: { info: (msg, data) => logged.push([msg, data]) } });
  assert.equal((await q('SELECT count(*)::int AS n FROM tenancy.organisations WHERE id = $1', [IDS.orgClosed]))[0].n, 0);
  assert.equal(logged.find(([m]) => m === 'record retention applied')?.[1].organisations, 1);
});

test('records past 7 years are deleted on the schedule; recent ones stay', async () => {
  await resetTestDatabase();
  await seedTwoTenants(owner);
  // Org B's employee left 8 years ago; org A's is still employed.
  await q("UPDATE workforce.employments SET start_date = '2015-01-05', end_date = current_date - interval '8 years' WHERE id = $1", [IDS.employmentB]);
  await q("UPDATE workforce.employee_records SET created_at = now() - interval '9 years' WHERE id = ANY($1)", [[IDS.employeeA, IDS.employeeB]]);
  // Pay runs and sync runs never change, so the guards are set aside while the test ages them.
  await withTransaction(owner, async (c) => {
    await c.query('ALTER TABLE payroll.pay_runs DISABLE TRIGGER pay_runs_guard');
    await c.query('ALTER TABLE payroll.sync_runs DISABLE TRIGGER sync_runs_guard');
    await c.query("UPDATE payroll.pay_runs SET period_start = current_date - interval '8 years' - interval '6 days', period_end = current_date - interval '8 years' WHERE organisation_id = $1", [IDS.orgB]);
    await c.query("UPDATE payroll.sync_runs SET started_at = now() - interval '8 years' WHERE organisation_id = $1", [IDS.orgB]);
    await c.query('ALTER TABLE payroll.pay_runs ENABLE TRIGGER pay_runs_guard');
    await c.query('ALTER TABLE payroll.sync_runs ENABLE TRIGGER sync_runs_guard');
  });
  const aBefore = await rowsOf(IDS.orgA);

  const r = await applyRecordRetention(app, { batchSize: 100 });
  assert.equal(r.employeeRecords, 1);
  assert.equal(r.payRuns, 1);
  assert.equal(r.syncRuns, 1, 'the sync run a pay code still names is kept');
  const b = await rowsOf(IDS.orgB);
  for (const t of ['workforce.employee_records', 'workforce.employments', 'workforce.employment_links', 'workforce.invitations', 'workforce.change_requests',
    'workforce.disputes', 'compliance.assessments', 'compliance.findings', 'compliance.remediations', 'compliance.assessment_releases',
    'classification.requests', 'classification.decisions', 'classification.ai_suggestions', 'investigation.cases', 'investigation.runs',
    'progression.reviews', 'personal.evidence_shares', 'payroll.employee_matches', 'payroll.pay_runs', 'payroll.pay_lines', 'payroll.timesheet_entries']) {
    assert.equal(b[t], 0, `${t} is deleted`);
  }
  assert.equal(b['payroll.sync_runs'], 1);
  assert.equal(b['payroll.raw_payloads'], 1);
  assert.ok(b['tenancy.workplaces'] && b['tenancy.memberships'] && b['payroll.connections'] && b['payroll.pay_codes'], 'the organisation itself stays');
  const history = await q('SELECT count(*)::int AS n FROM audit.row_changes WHERE row_id = ANY($1)', [[IDS.employeeB, IDS.employmentB, IDS.linkB]]);
  assert.equal(history[0].n, 0, 'their history goes too');
  assert.deepEqual(await rowsOf(IDS.orgA), { ...aBefore, 'audit.events': aBefore['audit.events'] }, 'a current employee is kept');
  const events = await q("SELECT details FROM audit.events WHERE organisation_id = $1 AND action = 'organisation.records_retention_applied' ORDER BY id", [IDS.orgB]);
  assert.deepEqual(events.map((e) => e.details), [{ employeeRecords: 1 }, { payRuns: 1 }, { syncRuns: 1 }]);
  assert.equal((await applyRecordRetention(app)).employeeRecords, 0, 'nothing left to do');
});

test('one sweep at a time, and the application cannot delete an organisation itself', async () => {
  const c = await owner.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT pg_advisory_xact_lock(hashtext('awardwise.apply_record_retention'))");
    assert.deepEqual(await retention(10), { skipped: true });
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
  await assert.rejects(app.query('SELECT tenancy.delete_organisation($1)', [IDS.orgA]), /permission denied/);
  await assert.rejects(app.query('SELECT workforce.delete_employee_records($1, $2)', [IDS.orgA, [IDS.employeeA]]), /permission denied/);
  await assert.rejects(app.query("UPDATE tenancy.organisations SET status = 'closed' WHERE id = $1", [IDS.orgA]), /permission denied/);
});
