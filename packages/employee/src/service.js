/**
 * The employee portal's read models (Milestone 012, ADR-0027). Everything
 * runs in the person's own user context: what they see of an employer is
 * decided by RLS over a VERIFIED link (0009, 0018). Queries also name the
 * current user's verified link explicitly, so a person who is also a member
 * of the employer never sees more here than an employee would.
 *
 * Employer-side identifiers of people (who decided, who reviewed) are left
 * out: the employee sees what was decided and why, not which staff member.
 */
import { NotFoundError } from '#platform/errors.js';
import { getVersionContent } from '#knowledgebase/service.js';
import { entitlementsFor } from '#rules/entitlements.js';
import { progressionFor } from '#progression/service.js';

const isoDate = (d) => (d === null || d === undefined ? null : typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));

// The person's own verified links (ADR-0014): the root of everything below.
const MY_EMPLOYMENTS = `
  SELECT e.organisation_id, e.id, e.employee_record_id, e.position_title, e.employment_type, e.engagement, e.start_date, e.end_date,
         l.id AS link_id, coalesce(o.trading_name, o.legal_name) AS organisation_name, w.name AS workplace_name,
         r.employee_number, r.given_name, r.family_name, r.preferred_name
    FROM workforce.employment_links l
    JOIN workforce.employments e ON e.organisation_id = l.organisation_id AND e.employee_record_id = l.employee_record_id
    JOIN workforce.employee_records r ON r.organisation_id = e.organisation_id AND r.id = e.employee_record_id
    JOIN tenancy.organisations o ON o.id = e.organisation_id
    LEFT JOIN tenancy.workplaces w ON w.organisation_id = e.organisation_id AND w.id = e.workplace_id
   WHERE l.user_id = app.current_user_id() AND l.status = 'verified'`;

export const toMyEmploymentDto = (e) => ({
  id: e.id, organisationId: e.organisation_id, organisationName: e.organisation_name, linkId: e.link_id,
  employeeNumber: e.employee_number, positionTitle: e.position_title, employmentType: e.employment_type, engagement: e.engagement,
  startDate: isoDate(e.start_date), endDate: isoDate(e.end_date), workplace: e.workplace_name ?? null,
});

const statusOn = (e, asAt) => (isoDate(e.start_date) > asAt ? 'future' : e.end_date && isoDate(e.end_date) < asAt ? 'ended' : 'current');

export async function listMyEmployments(c) {
  return (await c.query(`${MY_EMPLOYMENTS} ORDER BY (e.end_date IS NULL) DESC, e.start_date DESC, e.id`)).rows;
}

export async function getMyEmployment(c, employmentId) {
  const e = (await c.query(`${MY_EMPLOYMENTS} AND e.id = $1`, [employmentId])).rows[0];
  if (!e) throw new NotFoundError();
  return e;
}

/** Every classification decision on the employment, newest first, with the award and classification named. */
export async function classificationHistory(c, e) {
  const { rows } = await c.query(
    `SELECT d.id, d.outcome, d.classification_key, d.effective_from, d.reason, d.decided_at,
            r.instrument_id, i.code AS award_code, i.title AS award_title, k.title AS classification_title
       FROM classification.decisions d
       JOIN classification.requests r ON r.organisation_id = d.organisation_id AND r.id = d.request_id
       JOIN kb.instruments i ON i.id = r.instrument_id
       LEFT JOIN kb.classifications k ON k.instrument_version_id = r.kb_version_id AND k.classification_key = d.classification_key
      WHERE d.organisation_id = $1 AND r.employment_id = $2
      ORDER BY d.decided_at DESC, d.id`,
    [e.organisation_id, e.id]);
  return rows.map((d) => ({
    id: d.id, outcome: d.outcome, classificationKey: d.classification_key, classificationTitle: d.classification_title ?? null,
    effectiveFrom: isoDate(d.effective_from), reason: d.reason, decidedAt: d.decided_at,
    award: { instrumentId: d.instrument_id, code: d.award_code, title: d.award_title },
  }));
}

/** The confirmed classification in force on a date: the latest effective date, then the latest decision (as compliance does). */
export function classificationOn(history, asAt) {
  return history
    .filter((d) => d.outcome === 'confirmed' && d.effectiveFrom <= asAt)
    .sort((a, b) => (a.effectiveFrom === b.effectiveFrom ? String(b.decidedAt).localeCompare(String(a.decidedAt)) : b.effectiveFrom.localeCompare(a.effectiveFrom)))[0] ?? null;
}

/** The employment page: record, employment and classification history. */
export async function myEmploymentDetail(c, employmentId, asAt) {
  const e = await getMyEmployment(c, employmentId);
  const history = await classificationHistory(c, e);
  return {
    ...toMyEmploymentDto(e),
    status: statusOn(e, asAt),
    employee: { employeeNumber: e.employee_number, givenName: e.given_name, familyName: e.family_name, preferredName: e.preferred_name },
    classification: classificationOn(history, asAt),
    classificationHistory: history,
  };
}

/** What the award says the employee is entitled to, for the classification in force on asAt. */
export async function myEntitlements(c, employmentId, asAt) {
  const e = await getMyEmployment(c, employmentId);
  const current = classificationOn(await classificationHistory(c, e), asAt);
  const base = { employmentId, asAt, classification: current };
  if (!current) return { ...base, available: false, reason: 'Your employer has not confirmed a classification for this employment on this date.' };
  const version = (await c.query('SELECT * FROM kb.version_as_at($1, $2)', [current.award.instrumentId, asAt])).rows[0];
  const ruleSet = (await c.query('SELECT * FROM kb.rule_set_as_at($1, $2)', [current.award.instrumentId, asAt])).rows[0];
  if (!version) return { ...base, available: false, reason: `No published version of ${current.award.code} is in effect on ${asAt}.` };
  if (!ruleSet) return { ...base, available: false, reason: `No published rules for ${current.award.code} are in effect on ${asAt}.` };
  const content = await getVersionContent(c, version.id);
  return {
    ...base, available: true,
    award: current.award,
    kbReviewStatus: version.review_status, ruleSetReviewStatus: ruleSet.review_status,
    ...entitlementsFor({
      definition: ruleSet.definition,
      version: { id: version.id, label: version.version_label },
      ruleSet: { id: ruleSet.id, label: ruleSet.version_label },
      content, classificationKey: current.classificationKey, employmentType: e.employment_type, asAt,
    }),
  };
}

/** Progression (ADR-0021) for the person's own employment, without the reviewers' identities. */
export async function myProgression(c, employmentId, asAt) {
  const e = await getMyEmployment(c, employmentId);
  const p = await progressionFor(c, e.organisation_id, e.id, asAt);
  return { ...p, reviews: p.reviews.map(({ reviewedBy: _r, ...rest }) => rest) };
}

// ------------------------------------------------------------------ shared assessments

const MY_ASSESSMENTS = `
  SELECT a.organisation_id, a.id, a.employment_id, a.period_start, a.period_end, a.status, a.trigger, a.overall_category,
         a.expected_total, a.paid_total, a.difference, a.supersedes_id, a.superseded_by_id, a.created_at, a.superseded_at,
         rel.released_at, coalesce(o.trading_name, o.legal_name) AS organisation_name,
         v.review_status AS kb_review_status, rs.review_status AS rule_set_review_status
    FROM compliance.assessments a
    JOIN compliance.assessment_releases rel ON rel.organisation_id = a.organisation_id AND rel.assessment_id = a.id
    JOIN workforce.employments e ON e.organisation_id = a.organisation_id AND e.id = a.employment_id
    JOIN workforce.employment_links l ON l.organisation_id = e.organisation_id AND l.employee_record_id = e.employee_record_id
                                    AND l.user_id = app.current_user_id() AND l.status = 'verified'
    JOIN tenancy.organisations o ON o.id = a.organisation_id
    LEFT JOIN kb.instrument_versions v ON v.id = a.kb_version_id
    LEFT JOIN kb.rule_sets rs ON rs.id = a.rule_set_id`;

export const toMyAssessmentDto = (a) => ({
  id: a.id, organisationId: a.organisation_id, organisationName: a.organisation_name, employmentId: a.employment_id,
  periodStart: isoDate(a.period_start), periodEnd: isoDate(a.period_end), status: a.status, trigger: a.trigger,
  overall: a.overall_category, expectedTotal: a.expected_total, paidTotal: a.paid_total, difference: a.difference,
  kbReviewStatus: a.kb_review_status ?? null, ruleSetReviewStatus: a.rule_set_review_status ?? null,
  supersedesId: a.supersedes_id, supersededById: a.superseded_by_id, assessedAt: a.created_at, sharedAt: a.released_at,
});

export async function listMyAssessments(c, { employmentId = null, status = null } = {}) {
  const params = [];
  let where = 'true';
  if (employmentId) { params.push(employmentId); where += ` AND a.employment_id = $${params.length}`; }
  if (status) { params.push(status); where += ` AND a.status = $${params.length}`; }
  return (await c.query(`${MY_ASSESSMENTS} WHERE ${where} ORDER BY a.period_start DESC, a.created_at DESC LIMIT 200`, params)).rows.map(toMyAssessmentDto);
}

/**
 * A shared assessment in full: what was recorded (hours and pay), the
 * calculation, the findings and how each is being put right. The employer's
 * notes on remediation stay with the employer; the status and amount are the
 * employee's business.
 */
export async function getMyAssessment(c, id) {
  const a = (await c.query(`${MY_ASSESSMENTS} WHERE a.id = $1`, [id])).rows[0];
  if (!a) throw new NotFoundError();
  const full = (await c.query('SELECT input, result FROM compliance.assessments WHERE organisation_id = $1 AND id = $2', [a.organisation_id, id])).rows[0];
  const findings = (await c.query(
    `SELECT f.id, f.ordinal, f.category, f.code, f.title, f.detail, f.amount, m.status AS remediation_status, m.amount AS remediation_amount, m.closed_at AS remediation_closed_at
       FROM compliance.findings f LEFT JOIN compliance.remediations m ON m.organisation_id = f.organisation_id AND m.finding_id = f.id
      WHERE f.organisation_id = $1 AND f.assessment_id = $2 ORDER BY f.ordinal`,
    [a.organisation_id, id])).rows;
  const snapshot = full.input ?? {};
  return {
    ...toMyAssessmentDto(a),
    classification: snapshot.classification ? { key: snapshot.classification.key, effectiveFrom: snapshot.classification.effectiveFrom } : null,
    employmentType: snapshot.employment?.employmentType ?? null,
    shifts: snapshot.shifts ?? [],
    payItems: snapshot.payItems ?? [],
    calculation: full.result?.calculation ? {
      version: full.result.calculation.version, ruleSet: { id: full.result.calculation.ruleSet.id, label: full.result.calculation.ruleSet.label },
      lines: full.result.calculation.lines ?? [], totals: full.result.calculation.totals ?? null,
    } : null,
    refusal: full.result?.refusal ?? null,
    comparisons: full.result?.reconciliation?.comparisons ?? [],
    findings: findings.map((f) => ({
      id: f.id, ordinal: f.ordinal, category: f.category, code: f.code, title: f.title, detail: f.detail, amount: f.amount,
      remediation: f.remediation_status ? { status: f.remediation_status, amount: f.remediation_amount, closedAt: f.remediation_closed_at } : null,
    })),
  };
}

// ------------------------------------------------------------------ dashboard

export async function myDashboard(c, asAt) {
  const employments = await listMyEmployments(c);
  const current = [];
  for (const e of employments.filter((x) => statusOn(x, asAt) === 'current')) {
    current.push({ ...toMyEmploymentDto(e), classification: classificationOn(await classificationHistory(c, e), asAt) });
  }
  const one = async (sql) => (await c.query(sql)).rows[0];
  const links = await one(`SELECT count(*) FILTER (WHERE status = 'verified')::int AS verified, count(*) FILTER (WHERE status = 'claimed')::int AS claimed
                             FROM workforce.employment_links WHERE user_id = app.current_user_id()`);
  const requests = await one(`SELECT
      (SELECT count(*)::int FROM workforce.change_requests WHERE requested_by = app.current_user_id() AND status = 'open') AS corrections,
      (SELECT count(*)::int FROM workforce.disputes WHERE raised_by = app.current_user_id() AND status = 'open') AS disputes`);
  const records = await one(`SELECT
      (SELECT count(*)::int FROM personal.qualifications WHERE user_id = app.current_user_id() AND archived_at IS NULL) AS qualifications,
      (SELECT count(*)::int FROM personal.evidence_items WHERE user_id = app.current_user_id() AND archived_at IS NULL) AS evidence,
      (SELECT count(*)::int FROM personal.evidence_shares WHERE user_id = app.current_user_id() AND revoked_at IS NULL) AS shares`);
  const assessments = (await listMyAssessments(c, { status: 'current' }));
  const needsEvidence = [];
  for (const e of current) {
    const latest = (await classificationHistory(c, { organisation_id: e.organisationId, id: e.id }))[0];
    if (latest?.outcome === 'needs_evidence') needsEvidence.push({ employmentId: e.id, organisationName: e.organisationName, reason: latest.reason, decidedAt: latest.decidedAt });
  }
  return {
    asAt,
    links,
    employments: current,
    unclassified: current.filter((e) => !e.classification).length,
    classificationEvidenceRequested: needsEvidence,
    sharedAssessments: {
      current: assessments.length,
      withDiscrepancy: assessments.filter((a) => ['confirmed_discrepancy', 'potential_discrepancy'].includes(a.overall)).length,
      latest: assessments.slice(0, 5),
    },
    openRequests: requests,
    records,
  };
}
