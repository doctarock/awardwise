/**
 * Read models for the employer portal (Milestone 011, ADR-0026): the
 * dashboard summary and the employments overview. Run in the organisation's
 * context (RLS) and filter by organisation explicitly as well.
 *
 * Each section is computed only when the member's role grants the
 * permission that guards the underlying records; otherwise it is null, so the
 * portal never shows a count it could not open.
 */
import { PERMISSIONS as P } from '#organisations/permissions.js';

const isoDate = (d) => (d === null || d === undefined ? null : typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));

/** The confirmed classification in force on `asAt` per employment (latest effective date, then latest decision). */
const CURRENT_CLASSIFICATION = `
  SELECT DISTINCT ON (r.employment_id) r.employment_id, d.id AS decision_id, d.classification_key, d.effective_from, r.instrument_id
    FROM classification.decisions d
    JOIN classification.requests r ON r.organisation_id = d.organisation_id AND r.id = d.request_id
   WHERE d.organisation_id = $1 AND d.outcome = 'confirmed' AND d.effective_from <= $2
   ORDER BY r.employment_id, d.effective_from DESC, d.decided_at DESC`;

/** An ILIKE pattern matching `q` anywhere, with its own wildcards escaped. */
const like = (q) => `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

const CURRENT_EMPLOYMENT = 'e.start_date <= $2 AND (e.end_date IS NULL OR e.end_date >= $2)';

/**
 * @param {import('pg').PoolClient} c
 * @param {string} organisationId
 * @param {(permission: string) => boolean} can
 * @param {string} asAt YYYY-MM-DD
 */
export async function dashboard(c, organisationId, can, asAt) {
  const one = async (sql, params = [organisationId]) => (await c.query(sql, params)).rows[0];
  const out = { asAt, workforce: null, classification: null, compliance: null, remediation: null, payroll: null };

  if (can(P.EMPLOYEES_READ)) {
    const w = await one(
      `SELECT
         (SELECT count(*)::int FROM workforce.employee_records WHERE organisation_id = $1 AND status = 'active') AS active_employees,
         (SELECT count(*)::int FROM workforce.employments e WHERE e.organisation_id = $1 AND ${CURRENT_EMPLOYMENT}) AS current_employments,
         (SELECT count(*)::int FROM workforce.employment_links WHERE organisation_id = $1 AND status = 'claimed') AS claims_to_decide,
         (SELECT count(*)::int FROM workforce.employment_links WHERE organisation_id = $1 AND status = 'verified') AS connected_accounts,
         (SELECT count(*)::int FROM workforce.change_requests WHERE organisation_id = $1 AND status = 'open') AS open_change_requests,
         (SELECT count(*)::int FROM workforce.disputes WHERE organisation_id = $1 AND status = 'open') AS open_disputes,
         (SELECT count(*)::int FROM workforce.invitations WHERE organisation_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()) AS pending_invitations`,
      [organisationId, asAt]);
    out.workforce = {
      activeEmployees: w.active_employees, currentEmployments: w.current_employments, claimsToDecide: w.claims_to_decide,
      connectedAccounts: w.connected_accounts, openChangeRequests: w.open_change_requests, openDisputes: w.open_disputes, pendingInvitations: w.pending_invitations,
    };
  }

  if (can(P.CLASSIFICATION_READ)) {
    const k = await one(
      `WITH cur AS (${CURRENT_CLASSIFICATION})
       SELECT
         (SELECT count(*)::int FROM classification.requests WHERE organisation_id = $1 AND status = 'open') AS open_requests,
         (SELECT count(*)::int FROM workforce.employments e WHERE e.organisation_id = $1 AND ${CURRENT_EMPLOYMENT}
             AND NOT EXISTS (SELECT 1 FROM cur WHERE cur.employment_id = e.id)) AS unclassified`,
      [organisationId, asAt]);
    out.classification = { openRequests: k.open_requests, currentEmploymentsWithoutClassification: k.unclassified };
  }

  if (can(P.COMPLIANCE_READ)) {
    const rows = (await c.query(
      `SELECT a.overall_category, count(*)::int AS n,
              count(*) FILTER (WHERE v.review_status = 'unreviewed')::int AS unreviewed
         FROM compliance.assessments a LEFT JOIN kb.instrument_versions v ON v.id = a.kb_version_id
        WHERE a.organisation_id = $1 AND a.status = 'current' GROUP BY a.overall_category`, [organisationId])).rows;
    const byCategory = Object.fromEntries(['confirmed_discrepancy', 'potential_discrepancy', 'unresolved_interpretation', 'missing_information', 'no_discrepancy'].map((k) => [k, 0]));
    let onUnreviewed = 0;
    for (const r of rows) {
      byCategory[r.overall_category] = r.n;
      onUnreviewed += r.unreviewed;
    }
    const recent = (await c.query(
      `SELECT count(*)::int AS n FROM compliance.assessments WHERE organisation_id = $1 AND status = 'superseded' AND superseded_at > now() - interval '30 days'`,
      [organisationId])).rows[0].n;
    out.compliance = { currentAssessments: rows.reduce((s, r) => s + r.n, 0), byCategory, onUnreviewedAwardData: onUnreviewed, reassessedLast30Days: recent };

    const rem = (await c.query(
      `SELECT status, count(*)::int AS n, coalesce(sum(amount), 0)::numeric(14,2)::text AS amount
         FROM compliance.remediations WHERE organisation_id = $1 GROUP BY status`, [organisationId])).rows;
    const byStatus = Object.fromEntries(['open', 'in_progress', 'resolved', 'dismissed'].map((k) => [k, { count: 0, amount: '0.00' }]));
    for (const r of rem) byStatus[r.status] = { count: r.n, amount: r.amount };
    out.remediation = byStatus;
  }

  // Payroll data (ADR-0028): what stops imported pay runs being assessed.
  if (can(P.PAYROLL_READ)) {
    const p = await one(
      `SELECT
         (SELECT count(*)::int FROM payroll.connections WHERE organisation_id = $1 AND status = 'active') AS connections,
         (SELECT count(*)::int FROM payroll.pay_codes pc JOIN payroll.connections c ON c.organisation_id = pc.organisation_id AND c.id = pc.connection_id
            WHERE pc.organisation_id = $1 AND c.status = 'active' AND pc.category IS NULL) AS unmapped_pay_codes,
         (SELECT count(*)::int FROM payroll.employee_matches m JOIN payroll.connections c ON c.organisation_id = m.organisation_id AND c.id = m.connection_id
            WHERE m.organisation_id = $1 AND c.status = 'active' AND m.employment_id IS NULL) AS unmatched_employees,
         (SELECT count(*)::int FROM payroll.pay_runs WHERE organisation_id = $1) AS pay_runs`);
    out.payroll = { activeConnections: p.connections, unmappedPayCodes: p.unmapped_pay_codes, unmatchedEmployees: p.unmatched_employees, payRuns: p.pay_runs };
  }
  return out;
}

/**
 * Every employment with its employee, workplace and (when permitted) the
 * classification in force and the latest current assessment.
 */
export async function employmentsOverview(c, organisationId, can, { asAt, status = 'current', q = null }) {
  if (status === 'none') return employeesWithoutEmployment(c, organisationId, q);
  const params = [organisationId, asAt];
  const where = ['e.organisation_id = $1'];
  if (status === 'current') where.push(CURRENT_EMPLOYMENT);
  if (status === 'ended') where.push('e.end_date IS NOT NULL AND e.end_date < $2');
  if (status === 'future') where.push('e.start_date > $2');
  if (q) {
    params.push(like(q));
    where.push(`(r.given_name ILIKE $${params.length} OR r.family_name ILIKE $${params.length} OR r.preferred_name ILIKE $${params.length}
                 OR r.employee_number ILIKE $${params.length} OR e.position_title ILIKE $${params.length})`);
  }
  const withClass = can(P.CLASSIFICATION_READ);
  const withCompliance = can(P.COMPLIANCE_READ);
  const rows = (await c.query(
    `WITH cur AS (${withClass ? CURRENT_CLASSIFICATION : 'SELECT NULL::uuid AS employment_id, NULL::uuid AS decision_id, NULL::text AS classification_key, NULL::date AS effective_from, NULL::uuid AS instrument_id WHERE false'})
     SELECT e.id, e.employee_record_id, e.position_title, e.employment_type, e.engagement, e.start_date, e.end_date,
            r.given_name, r.family_name, r.preferred_name, r.employee_number, r.status AS employee_status,
            w.name AS workplace_name,
            cur.decision_id, cur.classification_key, cur.effective_from AS classified_from, i.code AS instrument_code, i.title AS instrument_title,
            ${withClass ? `(SELECT count(*)::int FROM classification.requests cr WHERE cr.organisation_id = e.organisation_id AND cr.employment_id = e.id AND cr.status = 'open')` : 'NULL::int'} AS open_requests,
            ${withCompliance ? `la.id AS assessment_id, la.overall_category, la.period_start AS assessed_from, la.period_end AS assessed_to` : 'NULL::uuid AS assessment_id, NULL::text AS overall_category, NULL::date AS assessed_from, NULL::date AS assessed_to'}
       FROM workforce.employments e
       JOIN workforce.employee_records r ON r.organisation_id = e.organisation_id AND r.id = e.employee_record_id
       LEFT JOIN tenancy.workplaces w ON w.organisation_id = e.organisation_id AND w.id = e.workplace_id
       LEFT JOIN cur ON cur.employment_id = e.id
       LEFT JOIN kb.instruments i ON i.id = cur.instrument_id
       ${withCompliance ? `LEFT JOIN LATERAL (SELECT a.id, a.overall_category, a.period_start, a.period_end FROM compliance.assessments a
                    WHERE a.organisation_id = e.organisation_id AND a.employment_id = e.id AND a.status = 'current'
                    ORDER BY a.period_start DESC, a.created_at DESC LIMIT 1) la ON true` : ''}
      WHERE ${where.join(' AND ')}
      ORDER BY r.family_name, r.given_name, e.start_date DESC, e.id
      LIMIT 1000`, params)).rows;
  return rows.map((r) => ({
    id: r.id,
    employee: { id: r.employee_record_id, givenName: r.given_name, familyName: r.family_name, preferredName: r.preferred_name, employeeNumber: r.employee_number, status: r.employee_status },
    positionTitle: r.position_title, employmentType: r.employment_type, engagement: r.engagement,
    startDate: isoDate(r.start_date), endDate: isoDate(r.end_date), workplaceName: r.workplace_name,
    classification: !withClass ? undefined : r.decision_id
      ? { decisionId: r.decision_id, classificationKey: r.classification_key, effectiveFrom: isoDate(r.classified_from), instrumentCode: r.instrument_code, instrumentTitle: r.instrument_title }
      : null,
    openClassificationRequests: withClass ? r.open_requests : undefined,
    latestAssessment: !withCompliance ? undefined : r.assessment_id
      ? { id: r.assessment_id, overall: r.overall_category, periodStart: isoDate(r.assessed_from), periodEnd: isoDate(r.assessed_to) }
      : null,
  }));
}

/** Employee records with no employment at all, in the same shape (id null, no employment fields). */
async function employeesWithoutEmployment(c, organisationId, q) {
  const params = [organisationId];
  let filter = '';
  if (q) {
    params.push(like(q));
    filter = `AND (r.given_name ILIKE $2 OR r.family_name ILIKE $2 OR r.preferred_name ILIKE $2 OR r.employee_number ILIKE $2)`;
  }
  const rows = (await c.query(
    `SELECT r.* FROM workforce.employee_records r
      WHERE r.organisation_id = $1 ${filter}
        AND NOT EXISTS (SELECT 1 FROM workforce.employments e WHERE e.organisation_id = r.organisation_id AND e.employee_record_id = r.id)
      ORDER BY r.family_name, r.given_name, r.id LIMIT 1000`, params)).rows;
  return rows.map((r) => ({
    id: null,
    employee: { id: r.id, givenName: r.given_name, familyName: r.family_name, preferredName: r.preferred_name, employeeNumber: r.employee_number, status: r.status },
    positionTitle: null, employmentType: null, engagement: null, startDate: null, endDate: null, workplaceName: null,
  }));
}
