/**
 * Disputes (Milestone 012, ADR-0027): an employee states, over their own
 * verified link, that something about their employment is wrong (their
 * classification, pay, progression, entitlements, or something else). Another
 * member of the organisation answers it: agreed, partly agreed or not agreed,
 * always with a response. The employee can withdraw an open dispute.
 * The database guard (0018) enforces who may do what; this module shapes it.
 */
import { ConflictError, NotFoundError } from '#platform/errors.js';
import { recordEvent } from '#platform/outbox.js';

export const DISPUTE_SUBJECTS = Object.freeze(['classification', 'pay', 'progression', 'entitlement', 'other']);
export const DISPUTE_OUTCOMES = Object.freeze(['agreed', 'partly_agreed', 'not_agreed']);
export const DISPUTE_STATUSES = Object.freeze(['open', 'resolved', 'withdrawn']);

const isoDate = (d) => (d === null || d === undefined ? null : typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));

const SELECT = `
  SELECT d.*, coalesce(o.trading_name, o.legal_name) AS organisation_name, u.display_name AS raised_by_name,
         r.given_name, r.family_name, r.preferred_name, r.employee_number
    FROM workforce.disputes d
    JOIN tenancy.organisations o ON o.id = d.organisation_id
    LEFT JOIN identity.users u ON u.id = d.raised_by
    LEFT JOIN workforce.employee_records r ON r.organisation_id = d.organisation_id AND r.id = d.employee_record_id`;

/** As the employee sees it: no staff identities. */
export const toMyDisputeDto = (d) => ({
  id: d.id, organisationId: d.organisation_id, organisationName: d.organisation_name, linkId: d.link_id, employmentId: d.employment_id,
  subject: d.subject, assessmentId: d.assessment_id, periodStart: isoDate(d.period_start), periodEnd: isoDate(d.period_end),
  statement: d.statement, status: d.status, outcome: d.outcome, response: d.response, raisedAt: d.raised_at, closedAt: d.closed_at,
});

/** As the employer sees it: who raised it, about which employee record, and who answered. */
export const toDisputeDto = (d) => ({
  ...toMyDisputeDto(d),
  employeeId: d.employee_record_id,
  employee: { givenName: d.given_name, familyName: d.family_name, preferredName: d.preferred_name, employeeNumber: d.employee_number },
  raisedBy: { userId: d.raised_by, displayName: d.raised_by_name },
  resolvedBy: d.resolved_by,
});

export async function raiseDispute(c, linkId, { subject, employmentId = null, assessmentId = null, periodStart = null, periodEnd = null, statement }) {
  const link = (await c.query(
    "SELECT organisation_id, id, employee_record_id, status FROM workforce.employment_links WHERE id = $1 AND user_id = app.current_user_id()", [linkId])).rows[0];
  if (!link) throw new NotFoundError();
  if (link.status !== 'verified') throw new ConflictError('A dispute can be raised only once your employer has verified your link.');
  const { rows } = await c.query(
    `INSERT INTO workforce.disputes (organisation_id, link_id, employee_record_id, employment_id, subject, assessment_id, period_start, period_end, statement)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [link.organisation_id, linkId, link.employee_record_id, employmentId, subject, assessmentId, periodStart, periodEnd, statement]);
  await recordEvent(c, {
    aggregateType: 'dispute', aggregateId: rows[0].id, organisationId: link.organisation_id,
    eventType: 'workforce.dispute_raised', payload: { disputeId: rows[0].id },
  });
  return (await c.query(`${SELECT} WHERE d.id = $1`, [rows[0].id])).rows[0];
}

export async function listMyDisputes(c) {
  return (await c.query(`${SELECT} WHERE d.raised_by = app.current_user_id() ORDER BY d.raised_at DESC LIMIT 500`)).rows;
}

export async function withdrawDispute(c, id) {
  const { rowCount } = await c.query("UPDATE workforce.disputes SET status = 'withdrawn' WHERE id = $1 AND raised_by = app.current_user_id()", [id]);
  if (!rowCount) throw new NotFoundError();
  return (await c.query(`${SELECT} WHERE d.id = $1`, [id])).rows[0];
}

export async function listDisputes(c, organisationId, { status = null } = {}) {
  const params = [organisationId];
  let where = 'd.organisation_id = $1';
  if (status) { params.push(status); where += ` AND d.status = $${params.length}`; }
  return (await c.query(`${SELECT} WHERE ${where} ORDER BY (d.status = 'open') DESC, d.raised_at DESC LIMIT 500`, params)).rows;
}

export async function resolveDispute(c, organisationId, id, { outcome, response }) {
  const d = (await c.query(`${SELECT} WHERE d.organisation_id = $1 AND d.id = $2`, [organisationId, id])).rows[0];
  if (!d) throw new NotFoundError();
  if (d.status !== 'open') throw new ConflictError('This dispute is already closed.');
  await c.query("UPDATE workforce.disputes SET status = 'resolved', outcome = $3, response = $4 WHERE organisation_id = $1 AND id = $2", [organisationId, id, outcome, response]);
  await recordEvent(c, {
    aggregateType: 'dispute', aggregateId: id, organisationId,
    eventType: 'workforce.dispute_resolved', payload: { disputeId: id, outcome },
  });
  return (await c.query(`${SELECT} WHERE d.organisation_id = $1 AND d.id = $2`, [organisationId, id])).rows[0];
}
