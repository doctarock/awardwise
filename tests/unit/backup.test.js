import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { backupKey, decryptStream, encryptStream, generateKey, keyId, parseKey, readEncrypted, verifyEncrypted, writeEncrypted } from '#backup/crypto.js';
import { safeErrors, toolCommand } from '#backup/pg-tools.js';
import { ownershipHandovers } from '#platform/migrations.js';

let dir;
before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'awardwise-crypto-')); });
after(() => rm(dir, { recursive: true, force: true }));
const key = backupKey(parseKey(generateKey()), 'a');
const options = { key, id: 'a', name: 'x' };

test('a key is exactly 32 bytes of base64', () => {
  assert.equal(parseKey(generateKey()).length, 32);
  for (const bad of [undefined, '', 'secret', 'A'.repeat(44), `${'A'.repeat(43)}=\n`, randomBytes(16).toString('base64'), randomBytes(48).toString('base64')]) assert.equal(parseKey(bad), null);
  const k = parseKey(generateKey());
  assert.match(keyId(k), /^[0-9a-f]{12}$/);
  assert.notDeepEqual(backupKey(k, 'a'), backupKey(k, 'b'));
});

test('streams and buffers round-trip, whichever wrote the file', async () => {
  for (const [i, size] of [0, 1, 65_536, 300_001].entries()) {
    const data = randomBytes(size);
    const [a, b] = [path.join(dir, `a${i}`), path.join(dir, `b${i}`)];
    await writeEncrypted(a, data, options);
    assert.equal(await encryptStream(Readable.from(size ? [data.subarray(0, 1), data.subarray(1)] : []), b, options), size);
    for (const file of [a, b]) {
      assert.ok((await readEncrypted(file, options)).equals(data));
      const chunks = [];
      await decryptStream(file, new Writable({ write(c, _e, done) { chunks.push(c); done(); } }), options);
      assert.ok(Buffer.concat(chunks).equals(data));
    }
  }
});

test('a wrong key, name or backup, and a shortened file, are refused', async () => {
  const file = path.join(dir, 'refused');
  await writeEncrypted(file, Buffer.from('SYNTHETIC'), options);
  for (const wrong of [{ key: randomBytes(32) }, { id: 'b' }, { name: 'y' }]) {
    await assert.rejects(readEncrypted(file, { ...options, ...wrong }), /damaged or was changed/);
    await assert.rejects(verifyEncrypted(file, { ...options, ...wrong }), /damaged or was changed/);
  }
  const short = path.join(dir, 'short');
  await writeFile(short, randomBytes(10));
  await assert.rejects(readEncrypted(short, options), /damaged/);
  await assert.rejects(verifyEncrypted(short, options), /damaged/);
});

test('passwords reach the PostgreSQL tools through the environment only', () => {
  const url = 'postgres://own%40er:s3cr%2Ft@db.example.test:6432/aw';
  const local = toolCommand('pg_dump', ['--format=custom'], url, { config: { DATABASE_SSL: 'verify-full', PG_TOOLS_PATH: path.join('opt', 'pg') }, env: {} });
  assert.equal(local.command, path.join('opt', 'pg', 'pg_dump'));
  assert.deepEqual(local.env, {
    PGHOST: 'db.example.test', PGPORT: '6432', PGUSER: 'own@er', PGPASSWORD: 's3cr/t', PGDATABASE: 'aw', PGSSLMODE: 'verify-full', PGSSLROOTCERT: 'system', PGAPPNAME: 'awardwise-pg_dump',
  });
  const inside = toolCommand('pg_dump', [], 'postgres://o:s3cret@localhost:55432/aw', { config: { DATABASE_SSL: 'disable', PG_TOOLS_CONTAINER: 'pg' }, env: {} });
  assert.deepEqual([inside.command, inside.env.PGHOST, inside.env.PGPORT], ['docker', '127.0.0.1', '5432']);
  for (const c of [local, inside]) assert.doesNotMatch(c.args.join(' '), /s3cr/);
});

test("errors from the tools never carry a row's contents", () => {
  const said = safeErrors('pg_restore: while PROCESSING TOC:\npg_restore: error: COPY failed for table "users": ERROR:  value too long\nCONTEXT:  COPY users, line 1: "someone@example.test"\nDETAIL: Key (email)=(someone@example.test)\n');
  assert.equal(said, 'pg_restore: error: COPY failed for table "users": ERROR:  value too long');
});

test('finds the functions a migration hands to another role', () => {
  assert.deepEqual(
    ownershipHandovers('ALTER FUNCTION kb.a(uuid, boolean) OWNER TO awardwise_x;\nALTER FUNCTION kb.b() OWNER TO awardwise_x;\n-- ALTER FUNCTION no.c() OWNER TO y;\nALTER FUNCTION app.d() STABLE;\nALTER FUNCTION ops.e() OWNER TO z;'),
    [{ schema: 'kb', role: 'awardwise_x' }, { schema: 'ops', role: 'z' }],
  );
});
