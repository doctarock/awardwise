/**
 * Payroll data at the database (Milestone 013, ADR-0028): raw payloads are
 * kept exactly as received and hashed by the database; sync runs are history;
 * imported rows never change; a pay code arrives unmapped and is mapped only
 * by a person; employees and other tenants see nothing.
 * All data is SYNTHETIC (tests/helpers/fixtures.js).
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { withTransaction } from '#platform/db.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext, IDS, seedTwoTenants } from '../helpers/fixtures.js';

let app;
let owner;
const A = { userId: IDS.userA, orgId: IDS.orgA };
const B = { userId: IDS.userB, orgId: IDS.orgB };
const code = (p) => p.then(() => null, (e) => e.code);
const rows = async (ctx, sql, params = []) => (await asContext(app, ctx, (c) => c.query(sql, params))).rows;
const asOwner = (sql, params = [], userId = IDS.userA) => withTransaction(owner, (c) => c.query(sql, params), { settings: { 'app.user_id': userId } });

/** A new running pay-lines import in tenant A, with its payload. */
async function runningImport(c, kind = 'pay_lines_csv') {
  const run = (await c.query('INSERT INTO payroll.sync_runs (organisation_id, connection_id, kind) VALUES ($1, $2, $3) RETURNING *', [IDS.orgA, IDS.payrollConnA, kind])).rows[0];
  const payload = (await c.query("INSERT INTO payroll.raw_payloads (organisation_id, sync_run_id, ordinal, source, media_type, body) VALUES ($1, $2, 0, 'x.csv', 'text/csv', convert_to('a,b', 'UTF8')) RETURNING *",
    [IDS.orgA, run.id])).rows[0];
  return { run, payload };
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

describe('raw payloads', () => {
  test('the database computes the hash and size of a plain payload; supplied ones are replaced', async () => {
    const r = (await rows(A, 'SELECT sha256, byte_size, convert_from(body, \'UTF8\') AS text FROM payroll.raw_payloads WHERE id = $1', [IDS.rawPayloadA]))[0];
    assert.equal(r.text, 'SYNTHETIC');
    assert.equal(r.sha256, createHash('sha256').update('SYNTHETIC').digest('hex'));
    assert.equal(r.byte_size, 9);
    // An encrypted payload must carry its hash (ADR-0034), so the column can be written; for a plain one the database's own wins.
    const supplied = await asContext(app, A, async (c) => {
      const { run } = await runningImport(c);
      return (await c.query("INSERT INTO payroll.raw_payloads (organisation_id, sync_run_id, ordinal, source, media_type, body, sha256, byte_size) VALUES ($1, $2, 1, 'y', 'text/csv', 'x', repeat('0', 64), 99) RETURNING sha256, byte_size", [IDS.orgA, run.id])).rows[0];
    });
    assert.equal(supplied.sha256, createHash('sha256').update('x').digest('hex'));
    assert.equal(supplied.byte_size, 1);
  });

  test('a payload never changes, even for the schema owner, and is added only while its run is running', async () => {
    assert.equal(await code(asContext(app, A, (c) => c.query("UPDATE payroll.raw_payloads SET source = 'z' WHERE id = $1", [IDS.rawPayloadA]))), '42501');
    assert.equal(await code(asOwner("UPDATE payroll.raw_payloads SET body = convert_to('changed', 'UTF8') WHERE id = $1", [IDS.rawPayloadA])), '55000');
    assert.equal(await code(asContext(app, A, (c) => c.query("INSERT INTO payroll.raw_payloads (organisation_id, sync_run_id, ordinal, source, media_type, body) VALUES ($1, $2, 5, 'late.csv', 'text/csv', 'x')",
      [IDS.orgA, IDS.syncRunA]))), '55000', 'the run has finished');
  });
});

describe('encrypted payloads (ADR-0034)', () => {
  const cipher = (n) => `decode(repeat('ab', ${n + 29}), 'hex')`;
  const insertEncrypted = (c, runId, ordinal, extra = '', size = 3) => c.query(
    `INSERT INTO payroll.raw_payloads (organisation_id, sync_run_id, ordinal, source, media_type, body_ciphertext, key_id, byte_size, sha256${extra ? ', body' : ''})
     VALUES ($1, $2, $3, 'e.csv', 'text/csv', ${cipher(3)}, repeat('a', 16), ${size}, repeat('1', 64)${extra}) RETURNING *`, [IDS.orgA, runId, ordinal]);

  test('an encrypted payload keeps the supplied hash and needs a size that matches its ciphertext', async () => {
    const row = await asContext(app, A, async (c) => {
      const { run } = await runningImport(c);
      return (await insertEncrypted(c, run.id, 1)).rows[0];
    });
    assert.equal(row.body, null);
    assert.equal(row.sha256, '1'.repeat(64));
    assert.equal(row.byte_size, 3);
    assert.equal(await code(asContext(app, A, async (c) => insertEncrypted(c, (await runningImport(c)).run.id, 1, '', 4))), '22023');
    assert.equal(await code(asContext(app, A, async (c) => insertEncrypted(c, (await runningImport(c)).run.id, 1, ", 'x'"))), '23514', 'not both plain and encrypted');
    assert.equal(await code(asContext(app, A, async (c) => {
      const { run } = await runningImport(c);
      await c.query(`INSERT INTO payroll.raw_payloads (organisation_id, sync_run_id, ordinal, source, media_type, body_ciphertext, byte_size, sha256) VALUES ($1, $2, 1, 'e', 'text/csv', ${cipher(3)}, 3, repeat('1', 64))`, [IDS.orgA, run.id]);
    })), '23514', 'ciphertext needs its key id');
  });

  test('only the schema owner may encrypt a stored payload, and nothing else about it may change', async () => {
    const plain = await asContext(app, A, async (c) => (await runningImport(c)).payload);
    const enc = (set) => asOwner(`UPDATE payroll.raw_payloads SET body = NULL, body_ciphertext = ${cipher(plain.byte_size)}, key_id = repeat('b', 16)${set} WHERE id = $1`, [plain.id]);
    assert.equal(await code(asContext(app, A, (c) => c.query(`UPDATE payroll.raw_payloads SET body = NULL, body_ciphertext = ${cipher(3)}, key_id = repeat('b', 16) WHERE id = $1`, [plain.id]))), '42501');
    assert.equal(await code(enc(", sha256 = repeat('2', 64)")), '55000', 'the hash stays');
    assert.equal(await code(enc(", source = 'other.csv'")), '55000', 'the description stays');
    assert.equal(await code(enc('')), null, 'encrypting is allowed');
    assert.equal(await code(asOwner("UPDATE payroll.raw_payloads SET body = convert_to('a,b', 'UTF8'), body_ciphertext = NULL, key_id = NULL WHERE id = $1", [plain.id])), '55000', 'never back to plain');
    assert.equal(await code(asOwner(`UPDATE payroll.raw_payloads SET body_ciphertext = ${cipher(plain.byte_size)} WHERE id = $1`, [plain.id])), '55000', 'only under a different key');
    assert.equal(await code(asOwner(`UPDATE payroll.raw_payloads SET body_ciphertext = ${cipher(plain.byte_size)}, key_id = repeat('c', 16) WHERE id = $1`, [plain.id])), null, 'a newer key is allowed');
  });
});

describe('sync runs', () => {
  test('a person requests a run; the requester and times are stamped; a finished run is history', async () => {
    const run = (await asContext(app, A, async (c) => (await runningImport(c)).run));
    assert.equal(run.requested_by, IDS.userA);
    assert.equal(run.status, 'running');
    assert.equal(await code(asContext(app, { orgId: IDS.orgA }, (c) => c.query("INSERT INTO payroll.sync_runs (organisation_id, connection_id, kind) VALUES ($1, $2, 'pay_lines_csv')", [IDS.orgA, IDS.payrollConnA]))), '42501');
    assert.equal(await code(asContext(app, A, (c) => c.query("UPDATE payroll.sync_runs SET status = 'failed', error = 'x' WHERE id = $1", [IDS.syncRunA]))), '55000');
    assert.equal(await code(asContext(app, A, (c) => c.query("UPDATE payroll.sync_runs SET kind = 'timesheets_csv' WHERE id = $1", [IDS.syncRunA]))), '42501');
  });

  test('a CSV connection takes CSV imports only, and only while active', async () => {
    assert.equal(await code(asContext(app, A, (c) => c.query("INSERT INTO payroll.sync_runs (organisation_id, connection_id, kind) VALUES ($1, $2, 'provider_sync')", [IDS.orgA, IDS.payrollConnA]))), '23514');
    const conn = (await rows(A, "INSERT INTO payroll.connections (organisation_id, provider, label) VALUES ($1, 'csv', 'SYNTHETIC to disconnect') RETURNING id", [IDS.orgA]))[0].id;
    await asContext(app, A, (c) => c.query("UPDATE payroll.connections SET status = 'disconnected' WHERE id = $1", [conn]));
    assert.equal(await code(asContext(app, A, (c) => c.query("INSERT INTO payroll.sync_runs (organisation_id, connection_id, kind) VALUES ($1, $2, 'pay_lines_csv')", [IDS.orgA, conn]))), '23514');
    assert.equal(await code(asContext(app, A, (c) => c.query("UPDATE payroll.connections SET status = 'active' WHERE id = $1", [conn]))), '55000', 'disconnected is final');
    assert.equal(await code(asContext(app, A, (c) => c.query("UPDATE payroll.connections SET provider = 'csv' WHERE id = $1", [IDS.payrollConnA]))), '42501');
  });
});

describe('imported rows', () => {
  test('pay lines and timesheet entries never change', async () => {
    assert.equal(await code(asContext(app, A, (c) => c.query("UPDATE payroll.pay_lines SET amount = '1.00' WHERE id = $1", [IDS.payLineA]))), '42501');
    assert.equal(await code(asOwner("UPDATE payroll.pay_lines SET amount = '1.00' WHERE id = $1", [IDS.payLineA])), '55000');
    assert.equal(await code(asOwner("UPDATE payroll.timesheet_entries SET ends_at = ends_at + interval '1 hour' WHERE id = $1", [IDS.timesheetEntryA])), '55000');
  });

  test('rows come only from a running run of their kind, of the pay run\'s connection, with that run\'s payload', async () => {
    const line = (c, run, payload) => c.query("INSERT INTO payroll.pay_lines (organisation_id, pay_run_id, sync_run_id, raw_payload_id, raw_ref, external_employee_id, pay_code, amount) VALUES ($1, $2, $3, $4, 'line 9', 'E1', 'ORD', '1.00')",
      [IDS.orgA, IDS.payRunA, run, payload]);
    assert.equal(await code(asContext(app, A, (c) => line(c, IDS.syncRunA, IDS.rawPayloadA))), '23514', 'a finished run');
    assert.equal(await code(asContext(app, A, async (c) => {
      const { run, payload } = await runningImport(c, 'timesheets_csv');
      await line(c, run.id, payload.id);
    })), '23514', 'pay lines from a timesheets import');
    assert.equal(await code(asContext(app, A, async (c) => {
      const { run } = await runningImport(c);
      await line(c, run.id, IDS.rawPayloadA);
    })), '23514', 'another run\'s payload');
    await asContext(app, A, async (c) => {
      const { run, payload } = await runningImport(c);
      await line(c, run.id, payload.id);
    });
  });

  test('a pay run keeps its period; its pointers name a running import of its own connection', async () => {
    assert.equal(await code(asContext(app, A, (c) => c.query("UPDATE payroll.pay_runs SET period_end = '2026-08-10' WHERE id = $1", [IDS.payRunA]))), '42501');
    assert.equal(await code(asOwner("UPDATE payroll.pay_runs SET period_end = '2026-08-10' WHERE id = $1", [IDS.payRunA])), '55000');
    assert.equal(await code(asContext(app, A, async (c) => {
      const { run } = await runningImport(c);
      await c.query("UPDATE payroll.sync_runs SET status = 'succeeded' WHERE id = $1", [run.id]);
      await c.query('UPDATE payroll.pay_runs SET lines_sync_run_id = $2 WHERE id = $1', [IDS.payRunA, run.id]);
    })), '23514', 'a finished run');
    assert.equal(await code(asContext(app, A, async (c) => {
      const { run } = await runningImport(c, 'timesheets_csv');
      await c.query('UPDATE payroll.pay_runs SET lines_sync_run_id = $2 WHERE id = $1', [IDS.payRunA, run.id]);
    })), '23514', 'a timesheets import as the source of lines');
    assert.ok(['23503', '23514'].includes(await code(asOwner('UPDATE payroll.pay_runs SET lines_sync_run_id = $2 WHERE id = $1', [IDS.payRunA, IDS.syncRunB]))), 'another tenant\'s run');
  });
});

describe('pay codes and employee matches', () => {
  test('a pay code arrives unmapped; a person maps it and is stamped', async () => {
    assert.equal(await code(asContext(app, A, async (c) => {
      const { run } = await runningImport(c);
      await c.query("INSERT INTO payroll.pay_codes (organisation_id, connection_id, code, first_seen_sync_run_id, category) VALUES ($1, $2, 'NEW', $3, 'ordinary')", [IDS.orgA, IDS.payrollConnA, run.id]);
    })), '42501', 'the category is not insertable');
    assert.equal(await code(asOwner("INSERT INTO payroll.pay_codes (organisation_id, connection_id, code, first_seen_sync_run_id, category) VALUES ($1, $2, 'NEW', $3, 'ordinary')",
      [IDS.orgA, IDS.payrollConnA, IDS.syncRunA])), '55000', 'never pre-mapped, even by the schema owner');
    const mapped = (await rows(A, "UPDATE payroll.pay_codes SET category = 'ordinary' WHERE id = $1 RETURNING mapped_by, mapped_at", [IDS.payCodeA]))[0];
    assert.equal(mapped.mapped_by, IDS.userA);
    assert.ok(mapped.mapped_at);
    assert.equal(await code(asContext(app, A, (c) => c.query('UPDATE payroll.pay_codes SET mapped_by = $2 WHERE id = $1', [IDS.payCodeA, IDS.userB]))), '42501');
    assert.equal(await code(asContext(app, A, (c) => c.query("UPDATE payroll.pay_codes SET category = 'bonus' WHERE id = $1", [IDS.payCodeA]))), '23514');
    const unmapped = (await rows(A, 'UPDATE payroll.pay_codes SET category = NULL WHERE id = $1 RETURNING mapped_by, mapped_at', [IDS.payCodeA]))[0];
    assert.deepEqual([unmapped.mapped_by, unmapped.mapped_at], [null, null]);
  });

  test('a match names an employment of the same organisation, and the matcher is stamped', async () => {
    assert.equal(await code(asContext(app, A, (c) => c.query('UPDATE payroll.employee_matches SET employment_id = $2 WHERE id = $1', [IDS.employeeMatchA, IDS.employmentB]))), '23503');
    const m = (await rows(A, "UPDATE payroll.employee_matches SET employment_id = NULL WHERE id = $1 RETURNING match_method, matched_by", [IDS.employeeMatchA]))[0];
    assert.deepEqual([m.match_method, m.matched_by], [null, null]);
    const again = (await rows(A, "UPDATE payroll.employee_matches SET employment_id = $2, match_method = 'person' WHERE id = $1 RETURNING match_method, matched_by", [IDS.employeeMatchA, IDS.employmentA]))[0];
    assert.deepEqual([again.match_method, again.matched_by], ['person', IDS.userA]);
  });
});

describe('who sees payroll data', () => {
  test('an employee, a person without a context and another tenant see none of it', async () => {
    for (const t of ['connections', 'sync_runs', 'raw_payloads', 'pay_codes', 'employee_matches', 'pay_runs', 'pay_lines', 'timesheet_entries']) {
      assert.deepEqual(await rows({ userId: IDS.personA }, `SELECT 1 FROM payroll.${t}`), [], `${t}: the employee`);
      assert.deepEqual(await rows({ userId: IDS.userA }, `SELECT 1 FROM payroll.${t}`), [], `${t}: no organisation context`);
      assert.deepEqual(await rows(B, `SELECT 1 FROM payroll.${t} WHERE organisation_id = $1`, [IDS.orgA]), [], `${t}: tenant B`);
    }
  });
});
