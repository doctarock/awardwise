/**
 * Personal records (ADR-0014): qualifications and evidence that belong to the
 * person, whatever happens to any employment, and the shares through which an
 * employer may see an evidence item.
 *
 * Evidence files live in object storage under a per-item key
 * (evidence/<user>/<item>), never content-addressed, so one person's file can
 * never be tied to another's and can be removed on its own later. Where
 * DATA_ENCRYPTION_KEY is set they are encrypted first, bound to their owner
 * and item, and stored as evidence/<user>/<item>.<key id> (ADR-0034).
 */
import { randomUUID } from 'node:crypto';
import { ConflictError, NotFoundError, ValidationError } from '#platform/errors.js';
import { recordEvent } from '#platform/outbox.js';
import { decrypt, encrypt } from '#platform/encryption.js';
import { readObject, sha256Hex } from '#platform/storage.js';

/** Accepted evidence types and how to check their bytes. `inline`: safe to show in the browser (sandboxed). */
export const EVIDENCE_TYPES = Object.freeze({
  'application/pdf': { inline: true, magic: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-' },
  'image/png': { inline: true, magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/jpeg': { inline: true, magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'text/plain': { inline: true, magic: (b) => !b.includes(0) },
});

/** The folder that holds one person's evidence files and nothing else. */
export const evidencePrefix = (userId) => `evidence/${userId}/`;

/** Where an item's file is stored: the key id is part of the name, so re-encrypting writes a new object. */
export const evidenceKey = (userId, itemId, keyId = null) => `${evidencePrefix(userId)}${itemId}${keyId ? `.${keyId}` : ''}`;

/** What an encrypted file is bound to: a copy moved to another person or item does not decrypt. */
export const evidenceContext = (userId, itemId) => `evidence:${userId}:${itemId}`;

/**
 * The object to store for a file: ciphertext under the current key, or the
 * plain bytes when there is no key (development).
 */
export function sealEvidence(keys, userId, itemId, buffer) {
  if (!keys) return { bytes: buffer, keyId: null, storedSha256: null, storageKey: evidenceKey(userId, itemId) };
  const { ciphertext, keyId } = encrypt(buffer, evidenceContext(userId, itemId), keys);
  return { bytes: ciphertext, keyId, storedSha256: sha256Hex(ciphertext), storageKey: evidenceKey(userId, itemId, keyId) };
}

/** An item's file as uploaded: decrypted, and checked against its recorded hash. */
export async function readEvidence(storage, row, keys) {
  const stored = await readObject(storage, row.storage_key);
  const body = row.key_id ? decrypt(stored, row.key_id, evidenceContext(row.user_id, row.id), keys) : stored;
  if (body.length !== Number(row.byte_size) || sha256Hex(body) !== row.sha256) throw new Error('A stored evidence file does not match its recorded hash.');
  return body;
}

export function checkEvidenceBytes(mediaType, buffer) {
  const spec = EVIDENCE_TYPES[mediaType];
  if (!spec) return `Evidence must be one of: ${Object.keys(EVIDENCE_TYPES).join(', ')}.`;
  if (buffer.length === 0) return 'The file is empty.';
  if (!spec.magic(buffer)) return `The file is not a valid ${mediaType} file.`;
  return null;
}

// ------------------------------------------------------------------ DTOs

export function toQualificationDto(row) {
  return {
    id: row.id,
    title: row.title,
    issuer: row.issuer,
    qualificationCode: row.qualification_code,
    aqfLevel: row.aqf_level,
    awardedOn: row.awarded_on,
    expiresOn: row.expires_on,
    notes: row.notes,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toEvidenceDto(row) {
  return {
    id: row.id,
    qualificationId: row.qualification_id,
    description: row.description,
    filename: row.filename,
    mediaType: row.media_type,
    byteSize: Number(row.byte_size),
    sha256: row.sha256,
    uploadedAt: row.uploaded_at,
    archivedAt: row.archived_at,
  };
}

export function toShareDto(row) {
  return {
    id: row.id,
    organisationId: row.organisation_id,
    evidenceId: row.evidence_item_id,
    linkId: row.link_id,
    sharedAt: row.shared_at,
    revokedAt: row.revoked_at,
    effective: row.revoked_at === null && row.link_status === 'verified' && !row.item_archived_at,
    ...(row.organisation_name !== undefined ? { organisationName: row.organisation_name } : {}),
  };
}

// ------------------------------------------------------------------ qualifications

const Q_COLUMNS = { title: 'title', issuer: 'issuer', qualificationCode: 'qualification_code', aqfLevel: 'aqf_level', awardedOn: 'awarded_on', expiresOn: 'expires_on', notes: 'notes' };

function checkQualificationDates({ awardedOn, expiresOn }) {
  if (awardedOn && expiresOn && expiresOn < awardedOn) {
    throw new ValidationError('The request is invalid.', [{ field: 'expiresOn', message: 'must not be before awardedOn' }]);
  }
}

export async function listQualifications(client, { includeArchived = false } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM personal.qualifications WHERE user_id = app.current_user_id() ${includeArchived ? '' : 'AND archived_at IS NULL'}
      ORDER BY archived_at NULLS FIRST, awarded_on DESC NULLS LAST, title`,
  );
  return rows;
}

export async function createQualification(client, input) {
  checkQualificationDates(input);
  const cols = Object.keys(input).filter((k) => Q_COLUMNS[k] && input[k] !== undefined);
  const { rows } = await client.query(
    `INSERT INTO personal.qualifications (user_id, ${cols.map((k) => Q_COLUMNS[k]).join(', ')})
     VALUES (app.current_user_id(), ${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
    cols.map((k) => input[k]),
  );
  return rows[0];
}

export async function updateQualification(client, id, changes) {
  const current = (await client.query('SELECT * FROM personal.qualifications WHERE id = $1 AND user_id = app.current_user_id()', [id])).rows[0];
  if (!current) throw new NotFoundError();
  if (current.archived_at) throw new ConflictError('An archived qualification cannot be changed.');
  checkQualificationDates({ awardedOn: changes.awardedOn ?? current.awarded_on, expiresOn: changes.expiresOn === undefined ? current.expires_on : changes.expiresOn });
  const fields = Object.keys(changes).filter((k) => Q_COLUMNS[k] && changes[k] !== undefined);
  const { rows } = await client.query(
    `UPDATE personal.qualifications SET ${fields.map((k, i) => `${Q_COLUMNS[k]} = $${i + 2}`).join(', ')}
      WHERE id = $1 AND user_id = app.current_user_id() RETURNING *`,
    [id, ...fields.map((k) => changes[k])],
  );
  return rows[0];
}

export async function archiveQualification(client, id) {
  const { rows } = await client.query(
    'UPDATE personal.qualifications SET archived_at = coalesce(archived_at, now()) WHERE id = $1 AND user_id = app.current_user_id() RETURNING *',
    [id],
  );
  if (!rows[0]) throw new NotFoundError();
  return rows[0];
}

// ------------------------------------------------------------------ evidence

export async function listEvidence(client, { includeArchived = false } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM personal.evidence_items WHERE user_id = app.current_user_id() ${includeArchived ? '' : 'AND archived_at IS NULL'}
      ORDER BY archived_at NULLS FIRST, uploaded_at DESC`,
  );
  return rows;
}

export async function getMyEvidence(client, id) {
  const { rows } = await client.query('SELECT * FROM personal.evidence_items WHERE id = $1 AND user_id = app.current_user_id()', [id]);
  if (!rows[0]) throw new NotFoundError();
  return rows[0];
}

/**
 * Store the bytes, then record the item. The key is new, so if the item is
 * refused the object belongs to nothing and is removed again.
 */
export async function createEvidence(client, storage, userId, { description, qualificationId, filename, mediaType, buffer }, { keys = null } = {}) {
  const problem = checkEvidenceBytes(mediaType, buffer);
  if (problem) throw new ValidationError(problem);
  if (qualificationId) {
    const q = (await client.query('SELECT archived_at FROM personal.qualifications WHERE id = $1 AND user_id = app.current_user_id()', [qualificationId])).rows[0];
    if (!q) throw new ValidationError('The request is invalid.', [{ field: 'qualificationId', message: 'is not one of your qualifications' }]);
  }
  const id = randomUUID();
  const { bytes, keyId, storedSha256, storageKey } = sealEvidence(keys, userId, id, buffer);
  await storage.putObject(storageKey, bytes, { contentType: keyId ? 'application/octet-stream' : mediaType });
  try {
    const { rows } = await client.query(
      `INSERT INTO personal.evidence_items (id, user_id, qualification_id, description, filename, media_type, byte_size, sha256, storage_key, key_id, stored_sha256)
       VALUES ($1, app.current_user_id(), $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [id, qualificationId ?? null, description, filename ?? null, mediaType, buffer.length, sha256Hex(buffer), storageKey, keyId, storedSha256],
    );
    return rows[0];
  } catch (err) {
    await storage.deletePrefix(storageKey).catch(() => {}); // the original error matters more
    throw err;
  }
}

/** Archive an item: it disappears from employers at once, and its shares are withdrawn. */
export async function archiveEvidence(client, id) {
  const { rows } = await client.query(
    'UPDATE personal.evidence_items SET archived_at = coalesce(archived_at, now()) WHERE id = $1 AND user_id = app.current_user_id() RETURNING *',
    [id],
  );
  if (!rows[0]) throw new NotFoundError();
  await client.query('UPDATE personal.evidence_shares SET revoked_at = now() WHERE evidence_item_id = $1 AND revoked_at IS NULL', [id]);
  return rows[0];
}

const SHARE_SELECT = `
  SELECT s.*, l.status AS link_status, i.archived_at AS item_archived_at, coalesce(o.trading_name, o.legal_name) AS organisation_name
    FROM personal.evidence_shares s
    JOIN workforce.employment_links l ON l.organisation_id = s.organisation_id AND l.id = s.link_id
    JOIN personal.evidence_items i ON i.id = s.evidence_item_id
    LEFT JOIN tenancy.organisations o ON o.id = s.organisation_id`;

export async function listMyShares(client) {
  const { rows } = await client.query(`${SHARE_SELECT} WHERE s.user_id = app.current_user_id() ORDER BY s.shared_at DESC`);
  return rows;
}

export async function shareEvidence(client, evidenceId, linkId) {
  const link = (await client.query(
    'SELECT organisation_id, status FROM workforce.employment_links WHERE id = $1 AND user_id = app.current_user_id()',
    [linkId],
  )).rows[0];
  if (!link) throw new ValidationError('The request is invalid.', [{ field: 'linkId', message: 'is not one of your employment links' }]);
  if (link.status !== 'verified') throw new ConflictError('Evidence can only be shared with an employer that has verified your link.');
  await getMyEvidence(client, evidenceId);
  const existing = (await client.query('SELECT id FROM personal.evidence_shares WHERE evidence_item_id = $1 AND link_id = $2 AND revoked_at IS NULL', [evidenceId, linkId])).rows[0];
  if (existing) throw new ConflictError('This evidence is already shared with that employer.');
  const { rows } = await client.query(
    'INSERT INTO personal.evidence_shares (organisation_id, evidence_item_id, link_id) VALUES ($1, $2, $3) RETURNING id',
    [link.organisation_id, evidenceId, linkId],
  );
  await recordEvent(client, {
    aggregateType: 'evidence_share', aggregateId: rows[0].id, organisationId: link.organisation_id,
    eventType: 'personal.evidence_shared', payload: { shareId: rows[0].id, linkId },
  });
  return (await client.query(`${SHARE_SELECT} WHERE s.id = $1`, [rows[0].id])).rows[0];
}

export async function revokeShare(client, shareId) {
  const { rowCount } = await client.query(
    'UPDATE personal.evidence_shares SET revoked_at = now() WHERE id = $1 AND user_id = app.current_user_id() AND revoked_at IS NULL',
    [shareId],
  );
  if (!rowCount) {
    const exists = (await client.query('SELECT 1 FROM personal.evidence_shares WHERE id = $1 AND user_id = app.current_user_id()', [shareId])).rows[0];
    if (!exists) throw new NotFoundError();
    throw new ConflictError('This share has already been withdrawn.');
  }
  return (await client.query(`${SHARE_SELECT} WHERE s.id = $1`, [shareId])).rows[0];
}

// ------------------------------------------------------------------ employer view

/** Evidence shared with the organisation in context, effective shares only (RLS also requires it). */
export async function listSharedEvidence(client, organisationId) {
  const { rows } = await client.query(
    `SELECT s.id AS share_id, s.shared_at, s.link_id, l.employee_record_id, u.display_name AS owner_name,
            i.id, i.description, i.filename, i.media_type, i.byte_size, i.sha256, i.uploaded_at, i.qualification_id, i.archived_at, i.storage_key,
            i.user_id, i.key_id,
            q.title AS qualification_title, q.issuer AS qualification_issuer, q.qualification_code, q.awarded_on AS qualification_awarded_on,
            q.expires_on AS qualification_expires_on
       FROM personal.evidence_shares s
       JOIN workforce.employment_links l ON l.organisation_id = s.organisation_id AND l.id = s.link_id AND l.status = 'verified'
       JOIN personal.evidence_items i ON i.id = s.evidence_item_id AND i.archived_at IS NULL
       JOIN identity.users u ON u.id = s.user_id
       LEFT JOIN personal.qualifications q ON q.id = i.qualification_id
      WHERE s.organisation_id = $1 AND s.revoked_at IS NULL
      ORDER BY s.shared_at DESC`,
    [organisationId],
  );
  return rows;
}

export function toSharedEvidenceDto(row) {
  return {
    shareId: row.share_id,
    sharedAt: row.shared_at,
    linkId: row.link_id,
    employeeId: row.employee_record_id,
    ownerName: row.owner_name,
    evidence: toEvidenceDto(row),
    qualification: row.qualification_id && row.qualification_title ? {
      id: row.qualification_id, title: row.qualification_title, issuer: row.qualification_issuer,
      qualificationCode: row.qualification_code, awardedOn: row.qualification_awarded_on, expiresOn: row.qualification_expires_on,
    } : null,
  };
}

export async function getSharedEvidence(client, organisationId, shareId) {
  const row = (await listSharedEvidence(client, organisationId)).find((r) => r.share_id === shareId);
  if (!row) throw new NotFoundError();
  return row;
}
