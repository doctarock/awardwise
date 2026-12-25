/**
 * Closing your own account (ADR-0029).
 *
 * The database decides what is erased and what stays (0020,
 * identity.close_account). This module checks the password, ends the person's
 * employment links so that their employers are told, and queues the removal of
 * their evidence files, all in the caller's transaction.
 */
import { AuthenticationError } from '#platform/errors.js';
import { enqueueJob } from '#platform/jobs.js';
import { DELETE_FILES_JOB } from '#personal/module.js';
import { leaveLink, listMyLinks } from '#workforce/links.js';
import { removeSecondFactor, requireSecondFactor } from './mfa.js';
import { verifyPassword } from './passwords.js';

const isActive = (link) => ['claimed', 'verified'].includes(link.status);

/** What closing the account would do, and what stands in the way. */
export async function previewClosure(client, { backupRetentionDays }) {
  const organisations = (await client.query('SELECT * FROM identity.account_closure_organisations()')).rows;
  const { rows: [r] } = await client.query(
    `SELECT EXISTS (SELECT 1 FROM identity.platform_admins WHERE user_id = app.current_user_id() AND revoked_at IS NULL) AS staff,
            identity.account_name_is_kept() AS name_kept,
            (SELECT count(*)::int FROM workforce.change_requests WHERE requested_by = app.current_user_id() AND status = 'open') AS corrections,
            (SELECT count(*)::int FROM workforce.disputes WHERE raised_by = app.current_user_id() AND status = 'open') AS disputes,
            (SELECT count(*)::int FROM personal.qualifications WHERE user_id = app.current_user_id()) AS qualifications,
            (SELECT count(*)::int FROM personal.evidence_items WHERE user_id = app.current_user_id()) AS evidence`,
  );
  return {
    canClose: !r.staff && !organisations.some((o) => o.outcome === 'needs_owner'),
    staffRole: r.staff,
    organisations: organisations.map((o) => ({ id: o.organisation_id, name: o.organisation_name, outcome: o.outcome })),
    employers: (await listMyLinks(client)).filter(isActive).map((l) => ({ name: l.organisation_name, status: l.status })),
    erased: { qualifications: r.qualifications, evidence: r.evidence },
    leftOpen: { corrections: r.corrections, disputes: r.disputes },
    nameKept: r.name_kept,
    backupRetentionDays,
  };
}

export async function closeAccount(client, { password, code }, { config }) {
  const { rows: [{ id, h }] } = await client.query('SELECT app.current_user_id() AS id, identity.current_password_hash() AS h');
  if (!h || !(await verifyPassword(password, h))) throw new AuthenticationError('The password is incorrect.');
  await requireSecondFactor(client, code, { config });
  await closeCurrentAccount(client, id);
}

/** Closes the account the transaction acts for. Also used after a restore, for accounts closed since the backup (ADR-0030). */
export async function closeCurrentAccount(client, id) {
  for (const link of (await listMyLinks(client)).filter(isActive)) await leaveLink(client, link.id, { accountClosed: true });
  await removeSecondFactor(client, id);
  await client.query('SELECT identity.close_account()');
  await enqueueJob(client, { type: DELETE_FILES_JOB, idempotencyKey: id, payload: { userId: id }, maxAttempts: 20 });
}
