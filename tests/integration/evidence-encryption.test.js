/**
 * Personal evidence files encrypted at rest (ADR-0034): stored encrypted
 * under a name for their key, read back byte for byte, refused without the
 * key, bound to their owner and item; files from before the key are
 * encrypted by the operator command, and a key change is finished by
 * running it again. All data is SYNTHETIC.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dataKeys, EncryptionKeyMissingError } from '#platform/encryption.js';
import { createFilesystemStorage } from '#platform/storage.js';
import { createEvidence, evidenceKey, readEvidence } from '#personal/service.js';
import { encryptStoredEvidence } from '#personal/encrypt-stored.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { asContext, IDS, seedTwoTenants } from '../helpers/fixtures.js';
import { startApi } from '../helpers/api.js';

const K1 = dataKeys({ DATA_ENCRYPTION_KEY: Buffer.alloc(32, 21).toString('base64') });
const K2 = dataKeys({ DATA_ENCRYPTION_KEY: Buffer.alloc(32, 22).toString('base64'), DATA_ENCRYPTION_PREVIOUS_KEYS: [Buffer.alloc(32, 21).toString('base64')] });
const K2_ONLY = dataKeys({ DATA_ENCRYPTION_KEY: Buffer.alloc(32, 22).toString('base64') });
const sha = (b) => createHash('sha256').update(b).digest('hex');

let app;
let owner;
let root;
let storage;
const rows = async (sql, params = []) => (await owner.query(sql, params)).rows;
const file = (key) => path.join(root, ...key.split('/'));
const exists = async (key) => Boolean(await storage.headObject(key));

const upload = (keys, text, userId = IDS.personA) => asContext(app, { userId }, (c) => createEvidence(c, storage, userId, {
  description: 'SYNTHETIC licence', filename: 'SYNTHETIC.txt', mediaType: 'text/plain', buffer: Buffer.from(text, 'utf8'),
}, { keys }));

before(async () => {
  await resetTestDatabase();
  owner = ownerPool();
  app = appPool(4);
  await seedTwoTenants(owner);
  // The fixtures' evidence rows have no files behind them; these tests need every row to have one.
  await owner.query('DELETE FROM personal.evidence_shares');
  await owner.query('DELETE FROM personal.evidence_items');
  root = await mkdtemp(path.join(tmpdir(), 'awardwise-evidence-'));
  storage = createFilesystemStorage(root);
});
after(async () => {
  await app.end();
  await owner.end();
  await rm(root, { recursive: true, force: true });
});

test('a file is stored encrypted under a name for its key, with the hash of each form, and reads back byte for byte', async () => {
  const text = 'SYNTHETIC forklift licence LF-0001';
  const item = await upload(K1, text);
  assert.equal(item.key_id, K1.current.id);
  assert.equal(item.storage_key, evidenceKey(IDS.personA, item.id, K1.current.id));
  assert.equal(item.sha256, sha(Buffer.from(text)));
  assert.equal(Number(item.byte_size), Buffer.byteLength(text));
  const stored = await readFile(file(item.storage_key));
  assert.equal(item.stored_sha256, sha(stored), 'backups check the stored bytes against this');
  assert.ok(!stored.includes(Buffer.from('SYNTHETIC')), 'nothing readable is stored');
  assert.equal((await readEvidence(storage, item, K1)).toString('utf8'), text);
});

test('without the key, or with another, a file is refused, not guessed at', async () => {
  const item = await upload(K1, 'SYNTHETIC first aid certificate');
  for (const keys of [null, K2_ONLY]) await assert.rejects(readEvidence(storage, item, keys), EncryptionKeyMissingError);
});

test('a file is bound to its owner and item, and checked against its hash', async () => {
  const a = await upload(K1, 'SYNTHETIC white card');
  const b = await upload(K1, 'SYNTHETIC white card');
  // B's object replaced by A's ciphertext: it does not decrypt as B's.
  await writeFile(file(b.storage_key), await readFile(file(a.storage_key)));
  await assert.rejects(readEvidence(storage, b, K1));
  await assert.rejects(readEvidence(storage, { ...a, user_id: IDS.personB }, K1), 'moved to another person');
  await assert.rejects(readEvidence(storage, { ...a, sha256: '0'.repeat(64) }, K1), /does not match its recorded hash/);
  // A plain file is checked too.
  const plain = await upload(null, 'SYNTHETIC plain file');
  await writeFile(file(plain.storage_key), 'SYNTHETIC plain filX');
  await assert.rejects(readEvidence(storage, plain, null), /does not match its recorded hash/);
  await owner.query('DELETE FROM personal.evidence_items WHERE id = ANY($1)', [[a.id, b.id, plain.id]]);
});

test('files from before the key are encrypted by the operator command, and a key change is finished by running it again', async () => {
  const plain = [await upload(null, 'SYNTHETIC plain one'), await upload(null, 'SYNTHETIC plain two', IDS.personB)];
  for (const p of plain) {
    assert.equal(p.key_id, null);
    assert.equal(p.storage_key, evidenceKey(p.user_id, p.id));
  }
  const total = Number((await rows('SELECT count(*) AS n FROM personal.evidence_items'))[0].n);

  const first = await encryptStoredEvidence(owner, storage, K1, { batchSize: 1 });
  assert.deepEqual(first, { encrypted: 2, reencrypted: 0, remaining: 0, leftover: [] });
  for (const p of plain) {
    const [row] = await rows('SELECT * FROM personal.evidence_items WHERE id = $1', [p.id]);
    assert.equal(row.key_id, K1.current.id);
    assert.equal(row.sha256, p.sha256, 'the record of what was uploaded is unchanged');
    assert.equal(row.stored_sha256, sha(await readFile(file(row.storage_key))));
    assert.equal(await exists(p.storage_key), false, 'the plain copy is gone');
    assert.deepEqual(await readEvidence(storage, row, K1), await readEvidence(storage, row, K2));
  }

  const before = await rows('SELECT id, storage_key FROM personal.evidence_items ORDER BY id');
  const second = await encryptStoredEvidence(owner, storage, K2);
  assert.deepEqual(second, { encrypted: 0, reencrypted: total, remaining: 0, leftover: [] });
  for (const old of before) assert.equal(await exists(old.storage_key), false, 'the copy under the old key is gone');
  for (const row of await rows('SELECT * FROM personal.evidence_items')) {
    assert.equal(row.key_id, K2.current.id);
    assert.ok((await readEvidence(storage, row, K2_ONLY)).toString('utf8').startsWith('SYNTHETIC'), 'the new key alone reads everything');
  }
  assert.deepEqual(await encryptStoredEvidence(owner, storage, K2), { encrypted: 0, reencrypted: 0, remaining: 0, leftover: [] }, 'nothing left to do');
  const audits = await rows("SELECT details FROM audit.events WHERE action = 'personal.evidence_encrypted' ORDER BY occurred_at");
  assert.equal(audits.reduce((n, a) => n + a.details.rows, 0), 2 + total);
});

test('the command stops at a file it cannot read, and changes nothing in that batch', async () => {
  const good = await upload(null, 'SYNTHETIC readable');
  const bad = await upload(null, 'SYNTHETIC damaged');
  await writeFile(file(bad.storage_key), 'SYNTHETIC damageX');
  await assert.rejects(encryptStoredEvidence(owner, storage, K2), /does not match its recorded hash/);
  for (const p of [good, bad]) {
    const [row] = await rows('SELECT key_id, storage_key FROM personal.evidence_items WHERE id = $1', [p.id]);
    assert.deepEqual(row, { key_id: null, storage_key: p.storage_key });
    assert.equal(await exists(evidenceKey(p.user_id, p.id, K2.current.id)), false, 'no new copy is left behind');
  }
  await owner.query('DELETE FROM personal.evidence_items WHERE id = ANY($1)', [[good.id, bad.id]]);
});

test('through the API: uploaded and downloaded as before; a server without the key answers 503', async () => {
  const withKey = await startApi(app, { STORAGE_PATH: root });
  const withoutKey = await startApi(app, { STORAGE_PATH: root, DATA_ENCRYPTION_KEY: '' });
  try {
    const client = withKey.client();
    const user = await client.register(`evidence-${Date.now()}@example.test`, 'Synthetic Evidence');
    await owner.query('UPDATE identity.users SET email_verified_at = now() WHERE id = $1', [user.id]);
    const text = 'SYNTHETIC licence via the API';
    const up = await fetch(`${withKey.baseUrl}/api/v1/me/evidence?description=SYNTHETIC`, {
      method: 'POST', body: text, headers: { 'content-type': 'text/plain', cookie: client.cookie, 'x-csrf-token': client.csrf },
    });
    assert.equal(up.status, 201, await up.clone().text());
    const { id } = (await up.json()).data;
    const [row] = await rows('SELECT storage_key, key_id FROM personal.evidence_items WHERE id = $1', [id]);
    assert.ok(row.key_id);
    assert.ok(!(await readFile(file(row.storage_key), 'latin1')).includes('SYNTHETIC'));
    const url = (api) => `${api.baseUrl}/api/v1/me/evidence/${id}/content`;
    const down = await fetch(url(withKey), { headers: { cookie: client.cookie } });
    assert.equal(down.status, 200);
    assert.equal(down.headers.get('content-length'), String(Buffer.byteLength(text)));
    assert.equal(await down.text(), text);
    const refused = await fetch(url(withoutKey), { headers: { cookie: client.cookie } });
    assert.equal(refused.status, 503);
    assert.equal((await refused.json()).error.code, 'encryption_key_missing');
  } finally {
    await withKey.stop();
    await withoutKey.stop();
  }
});
