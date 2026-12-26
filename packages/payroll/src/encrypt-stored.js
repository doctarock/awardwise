/**
 * Encrypt payroll uploads stored before there was a key, and re-encrypt
 * those under a previous key with the current one (ADR-0034).
 *
 * Runs with schema-owner credentials (`platform-admin encrypt-stored-data`):
 * the application role cannot change stored uploads. The database allows
 * this one change, and only if everything describing the bytes stays the
 * same; the bytes are checked against their recorded hash before and after.
 */
import { encrypt } from '#platform/encryption.js';
import { rawPayloadBody, rawPayloadContext } from './service.js';

/**
 * @param {import('pg').Pool} ownerPool
 * @param {NonNullable<ReturnType<typeof import('#platform/encryption.js').dataKeys>>} keys
 * @returns {Promise<{ encrypted: number, reencrypted: number, remaining: number }>}
 */
export async function encryptStoredPayloads(ownerPool, keys, { batchSize = 100 } = {}) {
  if (!keys) throw new Error('DATA_ENCRYPTION_KEY is not set.');
  let encrypted = 0;
  let reencrypted = 0;
  for (;;) {
    const client = await ownerPool.connect();
    let done = 0;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT id, organisation_id, sync_run_id, ordinal, body, body_ciphertext, key_id, sha256
           FROM payroll.raw_payloads WHERE key_id IS DISTINCT FROM $1
          ORDER BY received_at, id LIMIT $2 FOR UPDATE SKIP LOCKED`,
        [keys.current.id, batchSize],
      );
      for (const row of rows) {
        const body = rawPayloadBody(row, keys);
        const { ciphertext, keyId } = encrypt(body, rawPayloadContext(row.organisation_id, row.sync_run_id, row.ordinal), keys);
        await client.query('UPDATE payroll.raw_payloads SET body = NULL, body_ciphertext = $2, key_id = $3 WHERE id = $1', [row.id, ciphertext, keyId]);
        if (row.body) encrypted += 1;
        else reencrypted += 1;
      }
      if (rows.length) {
        await client.query(
          "INSERT INTO audit.events (actor_type, action, details) VALUES ('system', 'payroll.uploads_encrypted', $1::jsonb)",
          [JSON.stringify({ rows: rows.length, keyId: keys.current.id, via: 'cli' })],
        );
      }
      await client.query('COMMIT');
      done = rows.length;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    if (done < batchSize) break;
  }
  const remaining = Number((await ownerPool.query('SELECT count(*) AS n FROM payroll.raw_payloads WHERE key_id IS DISTINCT FROM $1', [keys.current.id])).rows[0].n);
  return { encrypted, reencrypted, remaining };
}
