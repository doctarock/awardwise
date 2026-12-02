/**
 * Audit events: append-only record of security-relevant and business actions.
 *
 * `details` must contain identifiers and field *names* only — never
 * passwords, tokens, pay amounts or other sensitive values.
 */

const ACTION = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

/**
 * @param {import('pg').Pool | import('pg').PoolClient} db
 * @param {{ action: string, organisationId?: string|null, actorUserId?: string|null,
 *           actorType?: 'user'|'system'|'anonymous', targetType?: string, targetId?: string,
 *           outcome?: 'success'|'failure'|'denied', requestId?: string, ip?: string, details?: object }} e
 */
export async function recordAuditEvent(db, e) {
  if (!ACTION.test(e.action)) throw new Error(`Invalid audit action: ${e.action}`);
  await db.query(
    `INSERT INTO audit.events (organisation_id, actor_user_id, actor_type, action, target_type, target_id, outcome, request_id, ip_address, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
    [
      e.organisationId ?? null,
      e.actorUserId ?? null,
      e.actorType ?? (e.actorUserId ? 'user' : 'anonymous'),
      e.action,
      e.targetType ?? null,
      e.targetId != null ? String(e.targetId) : null,
      e.outcome ?? 'success',
      e.requestId ?? null,
      safeInet(e.ip),
      JSON.stringify(e.details ?? {}),
    ],
  );
}

/** Accept only plausible IPv4/IPv6 literals for the inet column. */
function safeInet(ip) {
  if (typeof ip !== 'string') return null;
  const v = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  return /^[0-9a-fA-F:.]{2,45}$/.test(v) ? v : null;
}

/** Organisation audit events, newest first, keyset-paginated by id. */
export async function listAuditEvents(client, organisationId, { limit, cursor }) {
  const params = [organisationId, limit + 1];
  let where = 'organisation_id = $1';
  if (cursor?.i) {
    params.push(String(cursor.i));
    where += ` AND id < $${params.length}::bigint`;
  }
  const { rows } = await client.query(
    `SELECT id, occurred_at, actor_user_id, actor_type, action, target_type, target_id, outcome, request_id, details
       FROM audit.events WHERE ${where} ORDER BY id DESC LIMIT $2`,
    params,
  );
  return rows;
}

/** Field-level history of one record (from the row-change trigger). */
export async function listRowChanges(client, organisationId, tableName, rowId) {
  const { rows } = await client.query(
    `SELECT id, changed_at, operation, changed_by, request_id, changed_fields, old_data, new_data
       FROM audit.row_changes
      WHERE organisation_id = $1 AND table_name = $2 AND row_id = $3
      ORDER BY id`,
    [organisationId, tableName, rowId],
  );
  return rows;
}
