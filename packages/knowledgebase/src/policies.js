/**
 * Co-signed publication policies (ADR-0012). Staff side; runs as
 * awardwise_app with the staff member's context. The database guard
 * (kb.guard_publication_policy) enforces the publisher role, the second
 * approver, immutability of terms and one-way revocation; the checks here
 * exist to give clear messages first.
 */
import { ConflictError, ForbiddenError, NotFoundError } from '#platform/errors.js';

const SELECT = `
  SELECT p.*, f.key AS feed_key, f.name AS feed_name, i.code AS instrument_code,
         (p.status = 'active' AND p.expires_on <= current_date) AS expired,
         (p.status = 'active' AND p.valid_from > current_date) AS not_yet_valid
    FROM kb.publication_policies p
    JOIN ingest.feeds f ON f.id = p.feed_id
    JOIN kb.instruments i ON i.id = p.instrument_id`;

export function toPolicyDto(r) {
  return {
    id: r.id, instrumentId: r.instrument_id, instrumentCode: r.instrument_code, feedId: r.feed_id, feedKey: r.feed_key, feedName: r.feed_name,
    maxIncreasePercent: r.max_increase_percent, validFrom: r.valid_from, expiresOn: r.expires_on, rationale: r.rationale,
    status: r.status,
    effectiveStatus: r.expired ? 'expired' : r.not_yet_valid ? 'not_yet_valid' : r.status,
    createdBy: r.created_by, createdAt: r.created_at, approvedBy: r.approved_by, approvedAt: r.approved_at,
    revokedBy: r.revoked_by, revokedAt: r.revoked_at, revocationReason: r.revocation_reason,
  };
}

export async function listPolicies(client, { instrumentId } = {}) {
  const params = [];
  let where = '';
  if (instrumentId) {
    params.push(instrumentId);
    where = 'WHERE p.instrument_id = $1';
  }
  return (await client.query(`${SELECT} ${where} ORDER BY p.created_at DESC, p.id`, params)).rows;
}

export async function getPolicy(client, id, { forUpdate = false } = {}) {
  if (forUpdate) await client.query('SELECT id FROM kb.publication_policies WHERE id = $1 FOR UPDATE', [id]);
  return (await client.query(`${SELECT} WHERE p.id = $1`, [id])).rows[0] ?? null;
}

export async function createPolicy(client, input) {
  const pending = await client.query(
    "SELECT 1 FROM kb.publication_policies WHERE instrument_id = $1 AND feed_id = $2 AND status = 'pending_approval'",
    [input.instrumentId, input.feedId],
  );
  if (pending.rows.length) throw new ConflictError('A policy for this instrument and feed is already awaiting approval. Approve or revoke it first.');
  const { rows } = await client.query(
    `INSERT INTO kb.publication_policies (instrument_id, feed_id, max_increase_percent, valid_from, expires_on, rationale)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [input.instrumentId, input.feedId, input.maxIncreasePercent, input.validFrom, input.expiresOn, input.rationale],
  );
  return getPolicy(client, rows[0].id);
}

/**
 * Approve a pending policy (a different publisher from its creator). An
 * active policy for the same instrument and feed is revoked in the same
 * transaction, so renewal never leaves two active policies.
 * @returns {{ policy: object, replaced: string|null }}
 */
export async function approvePolicy(client, id, userId) {
  const p = await getPolicy(client, id, { forUpdate: true });
  if (!p) throw new NotFoundError();
  if (p.status !== 'pending_approval') throw new ConflictError(`Only a policy awaiting approval can be approved (it is ${p.status}).`);
  if (p.created_by === userId) throw new ForbiddenError('A publication policy must be approved by a different publisher from the one who created it.');
  const { rows: active } = await client.query(
    "SELECT id FROM kb.publication_policies WHERE instrument_id = $1 AND feed_id = $2 AND status = 'active' FOR UPDATE",
    [p.instrument_id, p.feed_id],
  );
  for (const a of active) {
    await client.query(
      "UPDATE kb.publication_policies SET status = 'revoked', revocation_reason = $2 WHERE id = $1",
      [a.id, `Replaced by policy ${id}.`],
    );
  }
  await client.query("UPDATE kb.publication_policies SET status = 'active' WHERE id = $1", [id]);
  return { policy: await getPolicy(client, id), replaced: active[0]?.id ?? null };
}

export async function revokePolicy(client, id, reason) {
  const p = await getPolicy(client, id, { forUpdate: true });
  if (!p) throw new NotFoundError();
  if (p.status === 'revoked') throw new ConflictError('This policy has already been revoked.');
  await client.query("UPDATE kb.publication_policies SET status = 'revoked', revocation_reason = $2 WHERE id = $1", [id, reason]);
  return getPolicy(client, id);
}
