/**
 * Payroll uploads encrypted at rest (ADR-0034): stored encrypted, read back
 * byte for byte, refused without the key, bound to their place; uploads from
 * before the key are encrypted by the operator command, and a key change is
 * finished by running it again. All data is SYNTHETIC.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { dataKeys, EncryptionKeyMissingError } from '#platform/encryption.js';
import { getRawPayload, rawPayloadBody, storeRawPayload } from '#payroll/service.js';
import { encryptStoredPayloads } from '#payroll/encrypt-stored.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext, IDS, seedTwoTenants } from '../helpers/fixtures.js';

const K1 = dataKeys({ DATA_ENCRYPTION_KEY: Buffer.alloc(32, 11).toString('base64') });
const K2 = dataKeys({ DATA_ENCRYPTION_KEY: Buffer.alloc(32, 12).toString('base64'), DATA_ENCRYPTION_PREVIOUS_KEYS: [Buffer.alloc(32, 11).toString('base64')] });
const K2_ONLY = dataKeys({ DATA_ENCRYPTION_KEY: Buffer.alloc(32, 12).toString('base64') });
const A = { userId: IDS.userA, orgId: IDS.orgA };
const B = { userId: IDS.userB, orgId: IDS.orgB };
const body = Buffer.from('Emp No,Total\nW1,$190.00\n', 'utf8');

let app;
let owner;
const rows = async (sql, params = []) => (await owner.query(sql, params)).rows;

async function encryptedUpload(keys) {
  return asContext(app, A, async (c) => {
    const run = (await c.query("INSERT INTO payroll.sync_runs (organisation_id, connection_id, kind) VALUES ($1, $2, 'pay_lines_csv') RETURNING id", [IDS.orgA, IDS.payrollConnA])).rows[0];
    const stored = await storeRawPayload(c, keys, { organisationId: IDS.orgA, syncRunId: run.id, ordinal: 0, source: 'synthetic.csv', mediaType: 'text/csv; charset=utf-8', body });
    return { runId: run.id, ...stored };
  });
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

test('an upload is stored encrypted, with the hash and size of what was received, and reads back byte for byte', async () => {
  const u = await encryptedUpload(K1);
  assert.equal(u.sha256, createHash('sha256').update(body).digest('hex'));
  assert.equal(u.byte_size, body.length);
  const [row] = await rows('SELECT body, body_ciphertext, key_id FROM payroll.raw_payloads WHERE id = $1', [u.id]);
  assert.equal(row.body, null);
  assert.equal(row.key_id, K1.current.id);
  assert.ok(!row.body_ciphertext.includes(Buffer.from('$190.00')));
  const read = await asContext(app, A, (c) => getRawPayload(c, IDS.orgA, u.runId, 0, { keys: K1 }));
  assert.deepEqual(read.body, body);
});

test('without the key, or with another, an encrypted upload is refused, not guessed at', async () => {
  const u = await encryptedUpload(K1);
  for (const keys of [null, K2_ONLY]) {
    await assert.rejects(asContext(app, A, (c) => getRawPayload(c, IDS.orgA, u.runId, 0, { keys })), EncryptionKeyMissingError);
  }
  // Other tenants still cannot see it at all.
  await assert.rejects(asContext(app, B, (c) => getRawPayload(c, IDS.orgA, u.runId, 0, { keys: K1 })), /not found/i);
});

test('an upload is bound to its organisation and place, and checked against its hash', async () => {
  const u = await encryptedUpload(K1);
  const [row] = await rows('SELECT * FROM payroll.raw_payloads WHERE id = $1', [u.id]);
  assert.deepEqual(rawPayloadBody(row, K1), body);
  assert.throws(() => rawPayloadBody({ ...row, organisation_id: IDS.orgB }, K1), 'copied to another organisation');
  assert.throws(() => rawPayloadBody({ ...row, ordinal: 1 }, K1), 'moved within the run');
  assert.throws(() => rawPayloadBody({ ...row, sha256: '0'.repeat(64) }, K1), /does not match its recorded hash/);
});

test('uploads from before the key are encrypted by the operator command, and a key change is finished by running it again', async () => {
  const plainBefore = await rows('SELECT id, sha256 FROM payroll.raw_payloads WHERE body IS NOT NULL ORDER BY id');
  assert.ok(plainBefore.length >= 2, 'the fixtures hold plain uploads');
  const total = Number((await rows('SELECT count(*) AS n FROM payroll.raw_payloads'))[0].n);

  const first = await encryptStoredPayloads(owner, K1, { batchSize: 1 });
  assert.deepEqual(first, { encrypted: plainBefore.length, reencrypted: 0, remaining: 0 });
  assert.equal(Number((await rows('SELECT count(*) AS n FROM payroll.raw_payloads WHERE body IS NOT NULL'))[0].n), 0);
  const fixture = (await rows('SELECT * FROM payroll.raw_payloads WHERE id = $1', [IDS.rawPayloadA]))[0];
  assert.equal(rawPayloadBody(fixture, K1).toString('utf8'), 'SYNTHETIC');
  assert.equal(fixture.sha256, plainBefore.find((p) => p.id === IDS.rawPayloadA).sha256, 'the hash is unchanged');

  const rotated = await encryptStoredPayloads(owner, K2);
  assert.deepEqual(rotated, { encrypted: 0, reencrypted: total, remaining: 0 });
  for (const r of await rows('SELECT * FROM payroll.raw_payloads')) {
    assert.equal(r.key_id, K2.current.id);
    assert.ok(rawPayloadBody(r, K2_ONLY), 'the previous key is no longer needed');
  }
  assert.deepEqual(await encryptStoredPayloads(owner, K2), { encrypted: 0, reencrypted: 0, remaining: 0 });
  const audit = await rows("SELECT details FROM audit.events WHERE action = 'payroll.uploads_encrypted' ORDER BY id");
  assert.ok(audit.length >= 2);
  assert.ok(audit.every((a) => a.details.via === 'cli' && /^[0-9a-f]{16}$/.test(a.details.keyId)));
});

test('the command stops at an upload it cannot read, and changes nothing in that batch', async () => {
  const u = await encryptedUpload(K2);
  await assert.rejects(encryptStoredPayloads(owner, dataKeys({ DATA_ENCRYPTION_KEY: Buffer.alloc(32, 13).toString('base64') })), EncryptionKeyMissingError);
  assert.equal((await rows('SELECT key_id FROM payroll.raw_payloads WHERE id = $1', [u.id]))[0].key_id, K2.current.id);
});
