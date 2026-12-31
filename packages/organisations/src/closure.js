/**
 * Closing an organisation (ADR-0035).
 *
 * The database decides who may close or reopen it and when it is deleted
 * (0027: tenancy.close_organisation, tenancy.reopen_organisation,
 * tenancy.apply_record_retention). This module checks the owner's password
 * and second factor, tells members and linked employees, and gathers the
 * download an owner takes before closing.
 */
import { AuthenticationError, ForbiddenError } from '#platform/errors.js';
import { recordEvent } from '#platform/outbox.js';
import { rawPayloadBody } from '#payroll/service.js';
import { requireSecondFactor } from '#identity/mfa.js';
import { verifyPassword } from '#identity/passwords.js';

export const CLOSURE_DAYS = 30;
export const ORGANISATION_CLOSED_EVENT = 'tenancy.organisation_closed';

export function requireOwner(ctx) {
  if (ctx.membership?.role_key !== 'owner') throw new ForbiddenError('Only an owner can do this.');
}

/** What closing would affect, for the confirmation page. */
export async function previewOrganisationClosure(client, organisationId) {
  const { rows: [r] } = await client.query(
    `SELECT (SELECT count(*)::int FROM workforce.employee_records WHERE organisation_id = $1) AS employees,
            (SELECT count(*)::int FROM workforce.employment_links WHERE organisation_id = $1 AND status = 'verified') AS linked,
            (SELECT count(*)::int FROM tenancy.memberships WHERE organisation_id = $1 AND status = 'active') AS members,
            (SELECT count(*)::int FROM payroll.pay_runs WHERE organisation_id = $1) AS pay_runs,
            (SELECT count(*)::int FROM workforce.disputes WHERE organisation_id = $1 AND status = 'open') AS open_disputes,
            (SELECT count(*)::int FROM workforce.change_requests WHERE organisation_id = $1 AND status = 'open') AS open_corrections`,
    [organisationId],
  );
  return {
    employees: r.employees,
    linkedEmployees: r.linked,
    members: r.members,
    payRuns: r.pay_runs,
    openDisputes: r.open_disputes,
    openCorrections: r.open_corrections,
    days: CLOSURE_DAYS,
  };
}

/** Close it, after the owner's password and second factor. Members and linked employees are told. */
export async function closeOrganisation(client, organisationId, { password, code }, { config }) {
  const { rows: [{ h }] } = await client.query('SELECT identity.current_password_hash() AS h');
  if (!h || !(await verifyPassword(password, h))) throw new AuthenticationError('The password is incorrect.');
  await requireSecondFactor(client, code, { config });
  const { rows: [{ delete_after: deleteAfter }] } = await client.query('SELECT tenancy.close_organisation($1) AS delete_after', [organisationId]);
  await recordEvent(client, {
    aggregateType: 'organisation', aggregateId: organisationId, organisationId,
    eventType: ORGANISATION_CLOSED_EVENT, payload: { organisationId, deleteAfter: deleteAfter.toISOString(), closedBy: (await client.query('SELECT app.current_user_id() AS id')).rows[0].id },
  });
  return deleteAfter;
}

export async function reopenOrganisation(client, organisationId) {
  await client.query('SELECT tenancy.reopen_organisation($1)', [organisationId]);
}

/**
 * Everything the organisation holds, for the owner to keep before closing:
 * every table, its audit log and row history, and the payroll uploads as
 * received (decrypted). Organisation members' and employees' passwords,
 * sessions and personal records are not the organisation's and are not in it.
 */
const TABLES = [
  'tenancy.workplaces', 'tenancy.memberships',
  'workforce.employee_records', 'workforce.employments', 'workforce.invitations', 'workforce.employment_links',
  'workforce.change_requests', 'workforce.disputes',
  'classification.requests', 'classification.ai_suggestions', 'classification.decisions',
  'investigation.cases', 'investigation.runs',
  'compliance.assessments', 'compliance.findings', 'compliance.remediations', 'compliance.assessment_releases',
  'progression.reviews', 'personal.evidence_shares',
  'payroll.connections', 'payroll.sync_runs', 'payroll.pay_codes', 'payroll.employee_matches',
  'payroll.pay_runs', 'payroll.pay_lines', 'payroll.timesheet_entries',
];
// Never part of a download: invitation token hashes; payroll uploads are added decrypted instead.
const OMIT = new Set(['token_hash', 'body', 'body_ciphertext']);

/** The columns of a table this role may read, less those never downloaded. */
async function columns(client, table) {
  const [schema, name] = table.split('.');
  const { rows } = await client.query(
    'SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position',
    [schema, name],
  );
  return rows.map((c) => c.column_name).filter((c) => !OMIT.has(c)).map((c) => `"${c}"`).join(', ');
}

export async function exportOrganisation(client, organisationId, { keys }) {
  const all = async (sql) => (await client.query(sql, [organisationId])).rows;
  const organisation = (await client.query('SELECT * FROM tenancy.organisations WHERE id = $1', [organisationId])).rows[0];
  const tables = {};
  for (const t of TABLES) tables[t] = await all(`SELECT ${await columns(client, t)} FROM ${t} WHERE organisation_id = $1 ORDER BY id`);
  const payloads = (await client.query('SELECT * FROM payroll.raw_payloads WHERE organisation_id = $1 ORDER BY received_at, id', [organisationId])).rows;
  tables['payroll.raw_payloads'] = payloads.map(({ body, body_ciphertext: ciphertext, ...row }) => ({
    ...row, body_base64: rawPayloadBody({ ...row, body, body_ciphertext: ciphertext }, keys).toString('base64'),
  }));
  return {
    exportedAt: new Date().toISOString(),
    format: 'awardwise-organisation-records/1',
    organisation,
    tables,
    auditEvents: await all('SELECT * FROM audit.events WHERE organisation_id = $1 ORDER BY id'),
    rowHistory: await all('SELECT * FROM audit.row_changes WHERE organisation_id = $1 ORDER BY id'),
  };
}
