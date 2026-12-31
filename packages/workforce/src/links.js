/**
 * Milestone 007 (ADR-0014): invitations, the claim → verify workflow,
 * the person's own view of their employment, and change requests.
 *
 * Employer functions run in an organisation context; person functions run in
 * a user-only context. RLS and the guard triggers in 0009 decide what each
 * can see and do; these functions only shape requests and results.
 */
import { enqueueJob } from '#platform/jobs.js';
import { ConflictError, NotFoundError, ValidationError } from '#platform/errors.js';
import { recordEvent } from '#platform/outbox.js';
import { NOTIFY_QUEUE, SEND_INVITATION_JOB } from '#notify/delivery.js';
import { hashSessionToken, isWellFormedToken } from '#identity/tokens.js';

export const INVITATION_TTL_DAYS = 14;
export const CHANGE_FIELDS = Object.freeze(['given_name', 'family_name', 'preferred_name', 'contact_email', 'other']);
const FIELD_TO_EMPLOYEE_COLUMN = { given_name: 'givenName', family_name: 'familyName', preferred_name: 'preferredName', contact_email: 'contactEmail' };

// ------------------------------------------------------------------ DTOs

export function invitationStatus(row) {
  if (row.accepted_at) return 'accepted';
  if (row.revoked_at) return 'withdrawn';
  if (new Date(row.expires_at) <= new Date()) return 'expired';
  return row.sent_at ? 'sent' : 'sending';
}

export function toInvitationDto(row) {
  return {
    id: row.id,
    employeeId: row.employee_record_id,
    email: row.email,
    status: invitationStatus(row),
    createdBy: row.created_by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    sentAt: row.sent_at,
    acceptedAt: row.accepted_at,
    acceptedBy: row.accepted_by,
    revokedAt: row.revoked_at,
  };
}

export function toLinkDto(row) {
  return {
    id: row.id,
    organisationId: row.organisation_id,
    employeeId: row.employee_record_id,
    status: row.status,
    claimedAt: row.claimed_at,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by,
    decisionNote: row.decision_note,
    closedAt: row.closed_at,
    closedBy: row.closed_by,
    closeNote: row.close_note,
    ...(row.user_id ? { userId: row.user_id } : {}),
    ...(row.claimant_name !== undefined ? { claimant: { displayName: row.claimant_name, email: row.claimant_closed ? null : row.claimant_email, accountClosed: Boolean(row.claimant_closed), emailVerified: Boolean(row.claimant_verified) } } : {}),
    ...(row.employee_given_name !== undefined ? { employee: { givenName: row.employee_given_name, familyName: row.employee_family_name, employeeNumber: row.employee_number } } : {}),
  };
}

export function toChangeRequestDto(row) {
  return {
    id: row.id,
    organisationId: row.organisation_id,
    linkId: row.link_id,
    employeeId: row.employee_record_id,
    requestedBy: row.requested_by,
    field: row.field,
    currentValue: row.current_value,
    proposedValue: row.proposed_value,
    reason: row.reason,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
    resolutionNote: row.resolution_note,
    ...(row.requester_name !== undefined ? { requester: { displayName: row.requester_name } } : {}),
  };
}

// ------------------------------------------------------------------ employer: invitations

const INVITATION_COLUMNS = 'organisation_id, id, employee_record_id, email, created_by, created_at, expires_at, sent_at, accepted_at, accepted_by, revoked_at, revoked_by';

/**
 * Invite the person behind an employee record. Withdraws any open invitation
 * for the same record. Refused while the record has a claimed or verified link.
 */
export async function createInvitation(client, organisationId, employeeId, email) {
  const emp = (await client.query('SELECT id, contact_email FROM workforce.employee_records WHERE organisation_id = $1 AND id = $2', [organisationId, employeeId])).rows[0];
  if (!emp) throw new NotFoundError();
  const to = email ?? emp.contact_email;
  if (!to) throw new ValidationError('The request is invalid.', [{ field: 'email', message: 'is required when the employee record has no contact email' }]);
  const active = await client.query(
    "SELECT status FROM workforce.employment_links WHERE organisation_id = $1 AND employee_record_id = $2 AND status IN ('claimed', 'verified')",
    [organisationId, employeeId],
  );
  if (active.rows[0]) throw new ConflictError(`This employee record already has a ${active.rows[0].status} link.`);
  await client.query(
    'UPDATE workforce.invitations SET revoked_at = now() WHERE organisation_id = $1 AND employee_record_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL',
    [organisationId, employeeId],
  );
  const { rows } = await client.query(
    `INSERT INTO workforce.invitations (organisation_id, employee_record_id, email, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(days => $4)) RETURNING ${INVITATION_COLUMNS}`,
    [organisationId, employeeId, to, INVITATION_TTL_DAYS],
  );
  await enqueueJob(client, { type: SEND_INVITATION_JOB, queue: NOTIFY_QUEUE, idempotencyKey: rows[0].id, payload: { invitationId: rows[0].id }, organisationId, maxAttempts: 8 });
  return rows[0];
}

export async function listInvitations(client, organisationId, { employeeId } = {}) {
  const params = [organisationId];
  let where = 'organisation_id = $1';
  if (employeeId) {
    params.push(employeeId);
    where += ' AND employee_record_id = $2';
  }
  const { rows } = await client.query(`SELECT ${INVITATION_COLUMNS} FROM workforce.invitations WHERE ${where} ORDER BY created_at DESC LIMIT 500`, params);
  return rows;
}

export async function revokeInvitation(client, organisationId, invitationId) {
  const { rows } = await client.query(
    `UPDATE workforce.invitations SET revoked_at = now() WHERE organisation_id = $1 AND id = $2 RETURNING ${INVITATION_COLUMNS}`,
    [organisationId, invitationId],
  );
  if (!rows[0]) throw new NotFoundError();
  return rows[0];
}

// ------------------------------------------------------------------ employer: links

const EMPLOYER_LINK_SELECT = `
  SELECT l.*, u.display_name AS claimant_name, u.email AS claimant_email, u.email_verified_at AS claimant_verified, u.status = 'closed' AS claimant_closed,
         e.given_name AS employee_given_name, e.family_name AS employee_family_name, e.employee_number
    FROM workforce.employment_links l
    JOIN identity.users u ON u.id = l.user_id
    JOIN workforce.employee_records e ON e.organisation_id = l.organisation_id AND e.id = l.employee_record_id`;

export async function listLinks(client, organisationId, { status, employeeId } = {}) {
  const params = [organisationId];
  const where = ['l.organisation_id = $1'];
  if (status) {
    params.push(status);
    where.push(`l.status = $${params.length}`);
  }
  if (employeeId) {
    params.push(employeeId);
    where.push(`l.employee_record_id = $${params.length}`);
  }
  const { rows } = await client.query(`${EMPLOYER_LINK_SELECT} WHERE ${where.join(' AND ')} ORDER BY l.claimed_at DESC LIMIT 500`, params);
  return rows;
}

async function getEmployerLink(client, organisationId, linkId) {
  const { rows } = await client.query(`${EMPLOYER_LINK_SELECT} WHERE l.organisation_id = $1 AND l.id = $2`, [organisationId, linkId]);
  if (!rows[0]) throw new NotFoundError();
  return rows[0];
}

/** verify | reject | end, by the employer. The database checks who may do what. */
export async function decideLink(client, organisationId, linkId, action, note) {
  const link = await getEmployerLink(client, organisationId, linkId);
  const target = { verify: 'verified', reject: 'rejected', end: 'ended' }[action];
  const noteColumn = action === 'end' ? 'close_note' : 'decision_note';
  const { rowCount } = await client.query(
    `UPDATE workforce.employment_links SET status = $3, ${noteColumn} = $4 WHERE organisation_id = $1 AND id = $2`,
    [organisationId, linkId, target, note ?? null],
  );
  if (!rowCount) throw new NotFoundError();
  const updated = await getEmployerLink(client, organisationId, linkId);
  await recordEvent(client, {
    aggregateType: 'employment_link', aggregateId: linkId, organisationId,
    eventType: action === 'end' ? 'workforce.link_ended' : 'workforce.claim_decided',
    payload: { linkId, userId: link.user_id, status: target },
  });
  return updated;
}

// ------------------------------------------------------------------ person

/** Accept an invitation with its emailed token. Returns the new (claimed) link, or null. */
export async function acceptInvitation(client, token) {
  if (!isWellFormedToken(token)) return null;
  const { rows } = await client.query('SELECT workforce.accept_invitation($1) AS id', [hashSessionToken(token)]);
  if (!rows[0].id) return null;
  return (await listMyLinks(client)).find((l) => l.id === rows[0].id);
}

/**
 * The person's links with the employer's name. Employee record details and
 * employments are visible (through RLS) only for verified links.
 */
export async function listMyLinks(client) {
  const { rows } = await client.query(
    `SELECT l.organisation_id, l.id, l.employee_record_id, l.status, l.claimed_at, l.decided_at, l.decision_note,
            l.closed_at, l.closed_by = app.current_user_id() AS closed_by_me, l.close_note, l.decided_by,
            coalesce(o.trading_name, o.legal_name) AS organisation_name, o.delete_after AS organisation_delete_after
       FROM workforce.employment_links l JOIN tenancy.organisations o ON o.id = l.organisation_id
      WHERE l.user_id = app.current_user_id()
      ORDER BY (l.status IN ('claimed', 'verified')) DESC, l.claimed_at DESC`,
  );
  return rows;
}

export async function getMyRecord(client, link) {
  const emp = (await client.query(
    'SELECT * FROM workforce.employee_records WHERE organisation_id = $1 AND id = $2',
    [link.organisation_id, link.employee_record_id],
  )).rows[0] ?? null;
  const employments = emp ? (await client.query(
    'SELECT * FROM workforce.employments WHERE organisation_id = $1 AND employee_record_id = $2 ORDER BY start_date DESC, id',
    [link.organisation_id, link.employee_record_id],
  )).rows : [];
  return { employee: emp, employments };
}

export async function getMyLink(client, linkId) {
  const link = (await listMyLinks(client)).find((l) => l.id === linkId);
  if (!link) throw new NotFoundError();
  return link;
}

/** Withdraw a claim, or end a verified link. `accountClosed`: because the person is closing their account. */
export async function leaveLink(client, linkId, { accountClosed = false } = {}) {
  const link = await getMyLink(client, linkId);
  const target = link.status === 'claimed' ? 'withdrawn' : 'ended';
  await client.query('UPDATE workforce.employment_links SET status = $2 WHERE id = $1 AND user_id = app.current_user_id()', [linkId, target]);
  // Shares into this employer stop working with the link; withdraw them explicitly too.
  await client.query(
    'UPDATE personal.evidence_shares SET revoked_at = now() WHERE link_id = $1 AND user_id = app.current_user_id() AND revoked_at IS NULL',
    [linkId],
  );
  await recordEvent(client, {
    aggregateType: 'employment_link', aggregateId: linkId, organisationId: link.organisation_id,
    eventType: 'workforce.link_left', payload: { linkId, status: target, ...(accountClosed ? { accountClosed: true } : {}) },
  });
  return getMyLink(client, linkId);
}

// ------------------------------------------------------------------ change requests

const CR_SELECT = `
  SELECT c.*, u.display_name AS requester_name
    FROM workforce.change_requests c LEFT JOIN identity.users u ON u.id = c.requested_by`;

export async function createChangeRequest(client, linkId, { field, proposedValue, reason }) {
  const link = await getMyLink(client, linkId);
  if (link.status !== 'verified') throw new ConflictError('A change can only be requested once your employer has verified your link.');
  const { rows } = await client.query(
    `INSERT INTO workforce.change_requests (organisation_id, link_id, employee_record_id, field, proposed_value, reason)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [link.organisation_id, linkId, link.employee_record_id, field, proposedValue ?? null, reason],
  );
  await recordEvent(client, {
    aggregateType: 'change_request', aggregateId: rows[0].id, organisationId: link.organisation_id,
    eventType: 'workforce.change_request_submitted', payload: { changeRequestId: rows[0].id },
  });
  return (await client.query(`${CR_SELECT} WHERE c.id = $1`, [rows[0].id])).rows[0];
}

export async function listMyChangeRequests(client) {
  const { rows } = await client.query(`${CR_SELECT} WHERE c.requested_by = app.current_user_id() ORDER BY c.created_at DESC LIMIT 500`);
  return rows;
}

export async function withdrawChangeRequest(client, id) {
  const { rowCount } = await client.query(
    "UPDATE workforce.change_requests SET status = 'withdrawn' WHERE id = $1 AND requested_by = app.current_user_id()",
    [id],
  );
  if (!rowCount) throw new NotFoundError();
  return (await client.query(`${CR_SELECT} WHERE c.id = $1`, [id])).rows[0];
}

export async function listChangeRequests(client, organisationId, { status } = {}) {
  const params = [organisationId];
  let where = 'c.organisation_id = $1';
  if (status) {
    params.push(status);
    where += ' AND c.status = $2';
  }
  const { rows } = await client.query(`${CR_SELECT} WHERE ${where} ORDER BY c.created_at DESC LIMIT 500`, params);
  return rows;
}

/**
 * Accept (and apply to the employee record) or decline a request. Accepting a
 * field change writes the proposed value; row history keeps the old one.
 * `applyChange(field, value)` updates the employee record (workforce service).
 */
export async function resolveChangeRequest(client, organisationId, id, { accept, note }, applyChange) {
  const cr = (await client.query(`${CR_SELECT} WHERE c.organisation_id = $1 AND c.id = $2`, [organisationId, id])).rows[0];
  if (!cr) throw new NotFoundError();
  if (cr.status !== 'open') throw new ConflictError('This request has already been resolved.');
  await client.query(
    'UPDATE workforce.change_requests SET status = $3, resolution_note = $4 WHERE organisation_id = $1 AND id = $2',
    [organisationId, id, accept ? 'accepted' : 'declined', note ?? null],
  );
  if (accept && cr.field !== 'other') {
    await applyChange(cr.employee_record_id, { [FIELD_TO_EMPLOYEE_COLUMN[cr.field]]: cr.proposed_value });
  }
  await recordEvent(client, {
    aggregateType: 'change_request', aggregateId: id, organisationId,
    eventType: 'workforce.change_request_resolved', payload: { changeRequestId: id, status: accept ? 'accepted' : 'declined' },
  });
  return (await client.query(`${CR_SELECT} WHERE c.id = $1`, [id])).rows[0];
}
