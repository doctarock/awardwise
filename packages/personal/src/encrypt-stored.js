/**
 * Encrypt evidence files stored before there was a key, and re-encrypt those
 * under a previous key with the current one (ADR-0034).
 *
 * Runs with schema-owner credentials (`platform-admin encrypt-stored-data`):
 * the application role cannot change where a file is stored. Each file is
 * read and checked against its recorded hash, written as a new object named
 * for the current key, and the row switched to it; the old object is deleted
 * only once that is committed, so a row always names an object it can read.
 */
import { readEvidence, sealEvidence } from './service.js';

/**
 * @param {import('pg').Pool} ownerPool
 * @param {object} storage
 * @param {NonNullable<ReturnType<typeof import('#platform/encryption.js').dataKeys>>} keys
 * @returns {Promise<{ encrypted: number, reencrypted: number, remaining: number, leftover: string[] }>}
 *   leftover: old objects that could not be deleted (the rows no longer refer to them)
 */
export async function encryptStoredEvidence(ownerPool, storage, keys, { batchSize = 50 } = {}) {
  if (!keys) throw new Error('DATA_ENCRYPTION_KEY is not set.');
  let encrypted = 0;
  let reencrypted = 0;
  const leftover = [];
  for (;;) {
    const client = await ownerPool.connect();
    const written = [];
    const replaced = [];
    let done = 0;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT * FROM personal.evidence_items WHERE key_id IS DISTINCT FROM $1
          ORDER BY uploaded_at, id LIMIT $2 FOR UPDATE SKIP LOCKED`,
        [keys.current.id, batchSize],
      );
      for (const row of rows) {
        const body = await readEvidence(storage, row, keys);
        const sealed = sealEvidence(keys, row.user_id, row.id, body);
        // No row names this object, so anything there is left from an interrupted run.
        await storage.deletePrefix(sealed.storageKey);
        await storage.putObject(sealed.storageKey, sealed.bytes, { contentType: 'application/octet-stream' });
        written.push(sealed.storageKey);
        await client.query(
          'UPDATE personal.evidence_items SET storage_key = $2, key_id = $3, stored_sha256 = $4 WHERE id = $1',
          [row.id, sealed.storageKey, sealed.keyId, sealed.storedSha256],
        );
        replaced.push(row.storage_key);
        if (row.key_id) reencrypted += 1;
        else encrypted += 1;
      }
      if (rows.length) {
        await client.query(
          "INSERT INTO audit.events (actor_type, action, details) VALUES ('system', 'personal.evidence_encrypted', $1::jsonb)",
          [JSON.stringify({ rows: rows.length, keyId: keys.current.id, via: 'cli' })],
        );
      }
      await client.query('COMMIT');
      done = rows.length;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      for (const key of written) await storage.deletePrefix(key).catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    for (const key of replaced) {
      try {
        await storage.deletePrefix(key);
      } catch {
        leftover.push(key);
      }
    }
    if (done < batchSize) break;
  }
  const remaining = Number((await ownerPool.query('SELECT count(*) AS n FROM personal.evidence_items WHERE key_id IS DISTINCT FROM $1', [keys.current.id])).rows[0].n);
  return { encrypted, reencrypted, remaining, leftover };
}
