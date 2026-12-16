/**
 * Compliance assessments (Milestone 009, ADR-0020): snapshot the input, pin
 * the rules in effect, calculate with the rules engine, reconcile with what
 * was paid, and store the assessment with its findings in one transaction.
 * A reassessment reuses the snapshot exactly and supersedes the earlier
 * assessment; only the rules (version and rule set in effect) can differ.
 */
import { createHash } from 'node:crypto';
import { ConflictError, NotFoundError, ValidationError } from '#platform/errors.js';
import { recordEvent } from '#platform/outbox.js';
import { canonical } from '#rules/evaluate.js';
import { CalculationRefusedError, evaluateShifts } from '#rules/service.js';
import { payItemProblems, reconcile } from './reconcile.js';

export const COMPLIANCE_ENGINE = 'awardwise-compliance/1.0.0';
export const REASSESSED_EVENT = 'compliance.reassessed';
const sha256 = (v) => createHash('sha256').update(canonical(v)).digest('hex');
const withoutChanges = ({ changes: _c, ...rest }) => rest;
const isoDate = (d) => (d === null || d === undefined ? null : typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));

/** The input snapshot: everything the assessment depends on except the rules. */
export async function buildSnapshot(c, organisationId, { employmentId, periodStart, periodEnd, shifts, publicHolidays = [], payItems, source }) {
  const problems = payItemProblems(payItems);
  if (!Array.isArray(shifts) || shifts.length > 500) problems.push({ field: 'shifts', message: 'must be a list of at most 500 shifts' });
  else shifts.forEach((s, i) => {
    const d = String(s?.start ?? '').slice(0, 10);
    if (d < periodStart || d > periodEnd) problems.push({ field: `shifts[${i}].start`, message: `must fall within the period ${periodStart} to ${periodEnd}` });
  });
  if (periodEnd < periodStart) problems.push({ field: 'periodEnd', message: 'must not be before periodStart' });
  if (problems.length) throw new ValidationError('The request is invalid.', problems);

  const employment = (await c.query('SELECT id, employment_type, start_date, end_date FROM workforce.employments WHERE organisation_id = $1 AND id = $2', [organisationId, employmentId])).rows[0];
  if (!employment) throw new NotFoundError();
  const decisions = (await c.query(
    `SELECT d.id, d.classification_key, d.effective_from, d.reason, d.snapshot, r.instrument_id
       FROM classification.decisions d JOIN classification.requests r ON r.organisation_id = d.organisation_id AND r.id = d.request_id
      WHERE d.organisation_id = $1 AND r.employment_id = $2 AND d.outcome = 'confirmed' AND d.effective_from <= $3
      ORDER BY d.effective_from DESC, d.decided_at DESC`,
    [organisationId, employmentId, periodEnd])).rows;
  const inForce = decisions.find((d) => isoDate(d.effective_from) <= periodStart) ?? null;
  const changedDuring = decisions.filter((d) => isoDate(d.effective_from) > periodStart);
  const outcome = inForce?.snapshot?.assessment?.candidates?.find((x) => x.classificationKey === inForce.classification_key)?.outcome ?? null;
  return {
    periodStart, periodEnd,
    employment: { id: employmentId, employmentType: employment.employment_type, startDate: isoDate(employment.start_date), endDate: isoDate(employment.end_date) },
    classification: inForce ? { decisionId: inForce.id, key: inForce.classification_key, instrumentId: inForce.instrument_id, effectiveFrom: isoDate(inForce.effective_from), outcome, reason: inForce.reason } : null,
    classificationChangedDuringPeriod: changedDuring.map((d) => ({ decisionId: d.id, effectiveFrom: isoDate(d.effective_from) })),
    shifts, publicHolidays, payItems,
    // Where the hours and pay came from, when imported (ADR-0028); absent for hand-entered input.
    ...(source ? { source } : {}),
  };
}

/** Calculate and reconcile a snapshot with the rules in effect now. */
export async function computeAssessment(c, snapshot) {
  const missing = [];
  if (!snapshot.classification) missing.push({ code: 'classification', text: 'There is no confirmed classification for this employment in force at the start of the period. Confirm one before assessing.' });
  if (snapshot.classificationChangedDuringPeriod.length) missing.push({ code: 'classification_changed', text: `The confirmed classification changes during the period (from ${snapshot.classificationChangedDuringPeriod.map((d) => d.effectiveFrom).join(', ')}). Assess each part of the period separately.` });
  if (snapshot.shifts.length === 0) missing.push({ code: 'shifts', text: 'No hours worked were recorded for the period.' });
  if (snapshot.payItems.length === 0) missing.push({ code: 'pay', text: 'No pay was recorded for the period.' });

  let evaluation = {};
  if (missing.length === 0) {
    try {
      evaluation = {
        result: await evaluateShifts(c, snapshot.classification.instrumentId, {
          employee: { classificationKey: snapshot.classification.key, employmentType: snapshot.employment.employmentType },
          shifts: snapshot.shifts, publicHolidays: snapshot.publicHolidays,
        }),
      };
    } catch (err) {
      if (!(err instanceof CalculationRefusedError)) throw err;
      evaluation = { refusal: { reason: err.details.reason, message: err.message } };
    }
  }
  const reconciliation = reconcile({ evaluation, payItems: snapshot.payItems, classification: snapshot.classification ?? { outcome: null, reason: null }, missing });
  return {
    pins: { ruleSetId: evaluation.result?.ruleSet.id ?? null, versionId: evaluation.result?.version.id ?? null },
    result: { engine: COMPLIANCE_ENGINE, calculation: evaluation.result ?? null, refusal: evaluation.refusal ?? null, reconciliation },
  };
}

async function store(c, organisationId, snapshot, computed, { trigger, supersedes = null }) {
  const r = computed.result.reconciliation;
  const result = supersedes ? {
    ...computed.result,
    changes: {
      previousAssessmentId: supersedes.id, previousOverall: supersedes.overall_category, overall: r.overall,
      previousPins: { ruleSetId: supersedes.rule_set_id, versionId: supersedes.kb_version_id }, pins: computed.pins,
      previousExpected: supersedes.expected_total, expected: r.expected, changed: sha256(withoutChanges(supersedes.result)) !== sha256(computed.result),
    },
  } : computed.result;
  const a = (await c.query(
    `INSERT INTO compliance.assessments (organisation_id, employment_id, period_start, period_end, instrument_id, decision_id, rule_set_id, kb_version_id,
            engine, input, input_sha256, result, result_sha256, expected_total, paid_total, difference, overall_category, supersedes_id, trigger)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12::jsonb, $13, $14, $15, $16, $17, $18, $19) RETURNING *`,
    [organisationId, snapshot.employment.id, snapshot.periodStart, snapshot.periodEnd, snapshot.classification?.instrumentId ?? null, snapshot.classification?.decisionId ?? null,
      computed.pins.ruleSetId, computed.pins.versionId, COMPLIANCE_ENGINE, JSON.stringify(snapshot), sha256(snapshot), JSON.stringify(result), sha256(result),
      r.expected, r.paid, r.difference, r.overall, supersedes?.id ?? null, trigger],
  )).rows[0];
  for (const [i, f] of r.findings.entries()) {
    await c.query(
      'INSERT INTO compliance.findings (organisation_id, assessment_id, ordinal, category, code, title, detail, amount) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [organisationId, a.id, i, f.category, f.code, f.title, f.detail, f.amount],
    );
  }
  if (supersedes) {
    await c.query("UPDATE compliance.assessments SET status = 'superseded', superseded_by_id = $3 WHERE organisation_id = $1 AND id = $2", [organisationId, supersedes.id, a.id]);
  }
  return a;
}

export async function createAssessment(c, organisationId, input) {
  const snapshot = await buildSnapshot(c, organisationId, input);
  return store(c, organisationId, snapshot, await computeAssessment(c, snapshot), { trigger: 'employer' });
}

/** Reassess with the same input under the rules in effect now; supersedes the assessment. */
export async function reassess(c, organisationId, assessmentId, { trigger }) {
  const old = (await c.query('SELECT * FROM compliance.assessments WHERE organisation_id = $1 AND id = $2 FOR UPDATE', [organisationId, assessmentId])).rows[0];
  if (!old) throw new NotFoundError();
  if (old.status !== 'current') throw new ConflictError('Only the current assessment can be reassessed.');
  const computed = await computeAssessment(c, old.input);
  const created = await store(c, organisationId, old.input, computed, { trigger, supersedes: old });
  await recordEvent(c, {
    aggregateType: 'compliance_assessment', aggregateId: created.id, eventType: REASSESSED_EVENT, organisationId,
    payload: { assessmentId: created.id, previousAssessmentId: old.id, overall: created.overall_category, previousOverall: old.overall_category },
  });
  return created;
}

/** Current assessments of an instrument whose pinned rules are no longer those in effect for their period. */
export async function staleAssessments(c, instrumentId) {
  const rows = (await c.query(
    "SELECT organisation_id, id, input, rule_set_id, kb_version_id FROM compliance.assessments WHERE instrument_id = $1 AND status = 'current'",
    [instrumentId])).rows;
  const stale = [];
  for (const a of rows) {
    const first = a.input.shifts.map((s) => String(s.start).slice(0, 10)).sort()[0];
    if (!first) continue;
    const v = (await c.query('SELECT id FROM kb.version_as_at($1, $2)', [instrumentId, first])).rows[0]?.id ?? null;
    const r = (await c.query('SELECT id FROM kb.rule_set_as_at($1, $2)', [instrumentId, first])).rows[0]?.id ?? null;
    if (v !== a.kb_version_id || r !== a.rule_set_id) stale.push({ organisationId: a.organisation_id, assessmentId: a.id });
  }
  return stale;
}

// ------------------------------------------------------------------ remediation

export async function openRemediation(c, organisationId, findingId, { amount, note }) {
  const f = (await c.query('SELECT category, amount FROM compliance.findings WHERE organisation_id = $1 AND id = $2', [organisationId, findingId])).rows[0];
  if (!f) throw new NotFoundError();
  if (!['confirmed_discrepancy', 'potential_discrepancy'].includes(f.category)) throw new ConflictError('Remediation is opened only for a discrepancy.');
  const exists = (await c.query('SELECT id FROM compliance.remediations WHERE organisation_id = $1 AND finding_id = $2', [organisationId, findingId])).rows[0];
  if (exists) throw new ConflictError('This finding already has a remediation.');
  return (await c.query(
    'INSERT INTO compliance.remediations (organisation_id, finding_id, amount, note) VALUES ($1, $2, $3, $4) RETURNING *',
    [organisationId, findingId, amount ?? f.amount, note ?? null])).rows[0];
}

export async function moveRemediation(c, organisationId, id, status, { note, amount }) {
  const r = (await c.query('SELECT status FROM compliance.remediations WHERE organisation_id = $1 AND id = $2 FOR UPDATE', [organisationId, id])).rows[0];
  if (!r) throw new NotFoundError();
  const allowed = { open: ['in_progress', 'resolved', 'dismissed'], in_progress: ['resolved', 'dismissed'] }[r.status] ?? [];
  if (!allowed.includes(status)) throw new ConflictError(`A remediation that is ${r.status} cannot become ${status}.`);
  if (['resolved', 'dismissed'].includes(status) && !note) throw new ValidationError('The request is invalid.', [{ field: 'note', message: `is required to mark it ${status}` }]);
  return (await c.query(
    `UPDATE compliance.remediations SET status = $3, resolution_note = CASE WHEN $3 IN ('resolved', 'dismissed') THEN $4 ELSE resolution_note END,
            note = CASE WHEN $3 = 'in_progress' AND $4::text IS NOT NULL THEN $4 ELSE note END, amount = coalesce($5, amount)
      WHERE organisation_id = $1 AND id = $2 RETURNING *`,
    [organisationId, id, status, note ?? null, amount ?? null])).rows[0];
}

// ------------------------------------------------------------------ reading

export const toAssessmentDto = (a) => ({
  id: a.id, employmentId: a.employment_id, periodStart: isoDate(a.period_start), periodEnd: isoDate(a.period_end), status: a.status, trigger: a.trigger,
  overall: a.overall_category, expectedTotal: a.expected_total, paidTotal: a.paid_total, difference: a.difference,
  pins: { ruleSetId: a.rule_set_id, versionId: a.kb_version_id, decisionId: a.decision_id, engine: a.engine },
  audit: { inputSha256: a.input_sha256, resultSha256: a.result_sha256 },
  // The pinned award version's review status now (ADR-0022): 'unreviewed' means the award data was not yet checked by a person.
  kbReviewStatus: a.kb_review_status ?? null,
  ruleSetReviewStatus: a.rule_set_review_status ?? null,
  supersedesId: a.supersedes_id, supersededById: a.superseded_by_id, createdBy: a.created_by, createdAt: a.created_at, supersededAt: a.superseded_at,
  // Shared with the employee (ADR-0027): when, and whether it was carried from the assessment this one replaced.
  sharedWithEmployee: a.shared_at ? { sharedAt: a.shared_at, carried: Boolean(a.shared_carried) } : null,
});

const ASSESSMENT_SELECT = `
  SELECT a.*, v.review_status AS kb_review_status, rs.review_status AS rule_set_review_status,
         rel.released_at AS shared_at, rel.carried_from_id IS NOT NULL AS shared_carried
    FROM compliance.assessments a
    LEFT JOIN kb.instrument_versions v ON v.id = a.kb_version_id
    LEFT JOIN kb.rule_sets rs ON rs.id = a.rule_set_id
    LEFT JOIN compliance.assessment_releases rel ON rel.organisation_id = a.organisation_id AND rel.assessment_id = a.id`;

export const ASSESSMENT_SHARED_EVENT = 'compliance.assessment_shared';

/**
 * Share a current assessment with the employee (ADR-0027). Idempotent; final
 * (a share is never withdrawn), and a reassessment of it is shared too.
 * Tells the people with a verified link to the employee record.
 */
export async function shareAssessment(c, organisationId, id) {
  const a = (await c.query('SELECT id, status, employment_id FROM compliance.assessments WHERE organisation_id = $1 AND id = $2', [organisationId, id])).rows[0];
  if (!a) throw new NotFoundError();
  const existing = (await c.query('SELECT id FROM compliance.assessment_releases WHERE organisation_id = $1 AND assessment_id = $2', [organisationId, id])).rows[0];
  if (!existing) {
    if (a.status !== 'current') throw new ConflictError('Only a current assessment can be shared; share the assessment that replaced it.');
    await c.query('INSERT INTO compliance.assessment_releases (organisation_id, assessment_id, employment_id) VALUES ($1, $2, $3)', [organisationId, id, a.employment_id]);
    await notifyShared(c, organisationId, id, a.employment_id);
  }
  return { created: !existing, assessment: await getAssessment(c, organisationId, id) };
}

/** Tell the people with a verified link to the employee record that an assessment is shared with them (in the employer's context). */
export async function notifyShared(c, organisationId, assessmentId, employmentId) {
  const links = (await c.query(
    `SELECT l.id FROM workforce.employment_links l JOIN workforce.employments e ON e.organisation_id = l.organisation_id AND e.employee_record_id = l.employee_record_id
      WHERE e.organisation_id = $1 AND e.id = $2 AND l.status = 'verified' ORDER BY l.id`, [organisationId, employmentId])).rows;
  if (links.length === 0) return;
  await recordEvent(c, {
    aggregateType: 'compliance_assessment', aggregateId: assessmentId, organisationId,
    eventType: ASSESSMENT_SHARED_EVENT, payload: { assessmentId, linkIds: links.map((l) => l.id) },
  });
}
export const toFindingDto = (f) => ({ id: f.id, ordinal: f.ordinal, category: f.category, code: f.code, title: f.title, detail: f.detail, amount: f.amount });
export const toRemediationDto = (r) => ({
  id: r.id, findingId: r.finding_id, status: r.status, amount: r.amount, note: r.note, resolutionNote: r.resolution_note,
  createdBy: r.created_by, createdAt: r.created_at, closedBy: r.closed_by, closedAt: r.closed_at, updatedAt: r.updated_at,
});

export async function getAssessment(c, organisationId, id, { full = false } = {}) {
  const a = (await c.query(
    `${ASSESSMENT_SELECT} WHERE a.organisation_id = $1 AND a.id = $2`, [organisationId, id])).rows[0];
  if (!a) throw new NotFoundError();
  const findings = (await c.query('SELECT * FROM compliance.findings WHERE organisation_id = $1 AND assessment_id = $2 ORDER BY ordinal', [organisationId, id])).rows;
  const remediations = (await c.query(
    'SELECT r.* FROM compliance.remediations r JOIN compliance.findings f ON f.organisation_id = r.organisation_id AND f.id = r.finding_id WHERE f.organisation_id = $1 AND f.assessment_id = $2',
    [organisationId, id])).rows;
  return {
    ...toAssessmentDto(a), findings: findings.map(toFindingDto), remediations: remediations.map(toRemediationDto),
    comparisons: a.result.reconciliation.comparisons, changes: a.result.changes ?? null,
    ...(full ? { input: a.input, result: a.result } : {}),
  };
}

export async function listAssessments(c, organisationId, { employmentId, status } = {}) {
  const params = [organisationId];
  let where = 'a.organisation_id = $1';
  if (employmentId) { params.push(employmentId); where += ` AND a.employment_id = $${params.length}`; }
  if (status) { params.push(status); where += ` AND a.status = $${params.length}`; }
  return (await c.query(
    `${ASSESSMENT_SELECT}
      WHERE ${where} ORDER BY a.period_start DESC, a.created_at DESC LIMIT 200`, params)).rows.map(toAssessmentDto);
}

/** Remediations with the finding, assessment and employee they concern (for the employer portal). */
export async function listRemediations(c, organisationId, { status } = {}) {
  const params = [organisationId];
  let where = 'm.organisation_id = $1';
  if (status) { params.push(status); where += ` AND m.status = $${params.length}`; }
  return (await c.query(
    `SELECT m.*, f.category AS finding_category, f.title AS finding_title, a.id AS assessment_id, a.employment_id, a.period_start, a.period_end,
            r.id AS employee_id, r.given_name, r.family_name, r.preferred_name
       FROM compliance.remediations m
       JOIN compliance.findings f ON f.organisation_id = m.organisation_id AND f.id = m.finding_id
       JOIN compliance.assessments a ON a.organisation_id = f.organisation_id AND a.id = f.assessment_id
       JOIN workforce.employments e ON e.organisation_id = a.organisation_id AND e.id = a.employment_id
       JOIN workforce.employee_records r ON r.organisation_id = e.organisation_id AND r.id = e.employee_record_id
      WHERE ${where} ORDER BY m.created_at DESC LIMIT 200`, params)).rows.map((r) => ({
    ...toRemediationDto(r),
    finding: { category: r.finding_category, title: r.finding_title },
    assessment: { id: r.assessment_id, employmentId: r.employment_id, periodStart: isoDate(r.period_start), periodEnd: isoDate(r.period_end) },
    employee: { id: r.employee_id, givenName: r.given_name, familyName: r.family_name, preferredName: r.preferred_name },
  }));
}
