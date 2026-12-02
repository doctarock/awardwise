import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checksum, loadMigrations, parseMigrationFilenames, planMigrations } from '#platform/migrations.js';

test('parses and orders migration filenames, ignoring non-sql files', () => {
  const list = parseMigrationFilenames(['0002_b.sql', 'README.md', '0001_a.sql']);
  assert.deepEqual(list.map((m) => m.file), ['0001_a.sql', '0002_b.sql']);
  assert.equal(list[0].version, 1);
});

test('rejects malformed and duplicate migration filenames', () => {
  assert.throws(() => parseMigrationFilenames(['1_a.sql']), /does not match/);
  assert.throws(() => parseMigrationFilenames(['0001_Bad-Name.sql']), /does not match/);
  assert.throws(() => parseMigrationFilenames(['0001_a.sql', '0001_b.sql']), /Duplicate migration version/);
});

test('checksum is stable across line-ending styles', () => {
  assert.equal(checksum('a\r\nb\r\n'), checksum('a\nb\n'));
  assert.notEqual(checksum('a'), checksum('b'));
});

const file = (version, sql = `-- ${version}`) => ({ version, name: `m${version}`, file: `${String(version).padStart(4, '0')}_m${version}.sql`, checksum: checksum(sql) });

test('plans pending migrations', () => {
  const files = [file(1), file(2), file(3)];
  const pending = planMigrations(files, [{ version: 1, name: 'm1', checksum: files[0].checksum }]);
  assert.deepEqual(pending.map((m) => m.version), [2, 3]);
});

test('refuses edited, missing or out-of-order migrations', () => {
  const files = [file(1), file(2)];
  assert.throws(() => planMigrations(files, [{ version: 1, name: 'm1', checksum: 'different' }]), /Checksum mismatch/);
  assert.throws(() => planMigrations([file(2)], [{ version: 1, name: 'm1', checksum: 'x' }]), /missing from disk/);
  assert.throws(() => planMigrations(files, [{ version: 2, name: 'm2', checksum: files[1].checksum }]), /older than the latest applied/);
});

test('the repository migrations load and are well-formed', async () => {
  const migrations = await loadMigrations();
  assert.ok(migrations.length >= 1);
  assert.equal(migrations[0].version, 1);
  migrations.forEach((m, i) => assert.equal(m.version, i + 1, 'versions are contiguous'));
});
