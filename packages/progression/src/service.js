/**
 * Progression for an employment (Milestone 010, ADR-0021), in the
 * organisation's context: the current confirmed classification, the published
 * rules in effect, the employee's shared coded qualifications, and the
 * employer's reviews, evaluated by evaluate.js. Nothing is stored except
 * reviews.
 */
import { AppError, NotFoundError, ValidationError } from '#platform/errors.js';
import { evaluateProgression, ProgressionError } from './evaluate.js';

export class ProgressionRefusedError extends AppError {
  constructor(err) {
    super('progression_refused', err.message, { status: 422, details: { reason: err.code, problems: err.problems } });
  }
}

const isoDate = (d) => (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));
const refuse = (code, message) => new ProgressionRefusedError(new ProgressionError(code, message));

async function context(c, organisationId, employmentId, asAt) {
  const employment = (await c.query('SELECT id, start_date FROM workforce.employments WHERE organisation_id = $1 AND id = $2', [organisationId, employmentId])).rows[0];
  if (!employment) throw new NotFoundError();
  const decision = (await c.query(
    `SELECT d.id, d.classification_key, d.effective_from, r.instrument_id
       FROM classification.decisions d JOIN classification.requests r ON r.organisation_id = d.organisation_id AND r.id = d.request_id
      WHERE d.organisation_id = $1 AND r.employment_id = $2 AND d.outcome = 'confirmed' AND d.effective_from <= $3
      ORDER BY d.effective_from DESC, d.decided_at DESC LIMIT 1`,
    [organisationId, employmentId, asAt])).rows[0];
  if (!decision) throw refuse('classification_missing', `The employment has no confirmed classification in force on ${asAt}.`);
  const version = (await c.query('SELECT * FROM kb.version_as_at($1, $2)', [decision.instrument_id, asAt])).rows[0];
  const ruleSet = (await c.query('SELECT * FROM kb.rule_set_as_at($1, $2)', [decision.instrument_id, asAt])).rows[0];
  if (!version) throw refuse('version_not_in_effect', `No published version of the award is in effect on ${asAt}.`);
  if (!ruleSet) throw refuse('rule_set_not_in_effect', `No published rule set of the award is in effect on ${asAt}.`);
  return { employment, decision, version, ruleSet };
}

export async function progressionFor(c, organisationId, employmentId, asAt) {
  const { employment, decision, version, ruleSet } = await context(c, organisationId, employmentId, asAt);
  const q = async (sql) => (await c.query(sql, [version.id])).rows;
  const content = {
    clauses: await q('SELECT clause_key FROM kb.clauses WHERE instrument_version_id = $1'),
    classifications: await q('SELECT classification_key, title FROM kb.classifications WHERE instrument_version_id = $1'),
  };
  // Reviews of this employment under any rule set of the award (the requirement ids are the award's), oldest first.
  const reviews = (await c.query(
    `SELECT v.id, v.path_id, v.requirement_id, v.outcome, v.note, v.evidence_share_id, v.reviewed_by, v.reviewed_at, v.rule_set_id
       FROM progression.reviews v JOIN kb.rule_sets rs ON rs.id = v.rule_set_id
      WHERE v.organisation_id = $1 AND v.employment_id = $2 AND rs.instrument_id = $3 ORDER BY v.reviewed_at, v.id`,
    [organisationId, employmentId, decision.instrument_id])).rows;
  const shared = (await c.query(
    `SELECT q.qualification_code AS code, s.id AS share_id
       FROM personal.evidence_shares s
       JOIN personal.evidence_items i ON i.id = s.evidence_item_id
       JOIN personal.qualifications q ON q.id = i.qualification_id
       JOIN workforce.employment_links l ON l.organisation_id = s.organisation_id AND l.id = s.link_id
       JOIN workforce.employments e ON e.organisation_id = l.organisation_id AND e.employee_record_id = l.employee_record_id
      WHERE s.organisation_id = $1 AND e.id = $2 AND s.revoked_at IS NULL AND l.status = 'verified' AND i.archived_at IS NULL
        AND q.qualification_code IS NOT NULL
      ORDER BY s.shared_at, s.id`,
    [organisationId, employmentId])).rows;
  try {
    return {
      ...evaluateProgression({
        progression: ruleSet.definition.progression, content,
        version: { id: version.id, label: version.version_label }, ruleSet: { id: ruleSet.id, label: ruleSet.version_label },
        current: { classificationKey: decision.classification_key, since: isoDate(decision.effective_from) },
        employmentStart: isoDate(employment.start_date), asAt,
        reviews: reviews.map((r) => ({ id: r.id, pathId: r.path_id, requirementId: r.requirement_id, outcome: r.outcome, reviewedAt: new Date(r.reviewed_at).toISOString(), evidenceShareId: r.evidence_share_id })),
        sharedQualifications: shared.map((s) => ({ code: s.code, shareId: s.share_id })),
      }),
      decisionId: decision.id,
      kbReviewStatus: version.review_status,
      reviews: reviews.map((r) => ({ id: r.id, pathId: r.path_id, requirementId: r.requirement_id, outcome: r.outcome, note: r.note, evidenceShareId: r.evidence_share_id, reviewedBy: r.reviewed_by, reviewedAt: r.reviewed_at, ruleSetId: r.rule_set_id })),
    };
  } catch (err) {
    if (err instanceof ProgressionError) throw new ProgressionRefusedError(err);
    throw err;
  }
}

/** Record a review of a requirement that time alone cannot satisfy. */
export async function addReview(c, organisationId, employmentId, { asAt, pathId, requirementId, outcome, note, evidenceShareId }) {
  const { ruleSet, decision } = await context(c, organisationId, employmentId, asAt);
  const path = ruleSet.definition.progression?.paths?.find((p) => p.id === pathId && p.from === decision.classification_key);
  const requirement = path?.requirements.find((r) => r.id === requirementId);
  if (!requirement) throw new ValidationError('The request is invalid.', [{ field: 'requirementId', message: 'is not a requirement of a path out of the current classification' }]);
  if (!['qualification', 'competency'].includes(requirement.type)) {
    throw new ValidationError('The request is invalid.', [{ field: 'requirementId', message: `${requirementId} is met by time alone and is not reviewed` }]);
  }
  if (outcome !== 'accepted' && !note) throw new ValidationError('The request is invalid.', [{ field: 'note', message: 'is required unless the requirement is accepted' }]);
  return (await c.query(
    `INSERT INTO progression.reviews (organisation_id, employment_id, rule_set_id, path_id, requirement_id, outcome, note, evidence_share_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [organisationId, employmentId, ruleSet.id, pathId, requirementId, outcome, note ?? null, evidenceShareId ?? null])).rows[0];
}
