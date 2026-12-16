/**
 * Classification requests, AI suggestions and decisions (Milestone 008,
 * ADR-0018). Runs in the organisation's context (RLS). The database enforces
 * that decisions are made by a signed-in person, are append-only and only
 * concern assessed classifications.
 */
import { AppError, ConflictError, NotFoundError, ValidationError } from '#platform/errors.js';
import { recordEvent } from '#platform/outbox.js';
import { getVersionContent } from '#knowledgebase/service.js';
import { AiOutputError, AiProviderError, AiUnavailableError, suggestionPrompt, validateSuggestion } from '#ai/suggestions.js';
import { CandidateError, generateCandidates } from './candidates.js';

export class ClassificationRefusedError extends AppError {
  constructor(err) {
    super('classification_refused', err.message, { status: 422, details: { reason: err.code, problems: err.problems } });
  }
}

export const toRequestDto = (r) => ({
  id: r.id, employmentId: r.employment_id, instrumentId: r.instrument_id, asAt: r.as_at, ruleSetId: r.rule_set_id, versionId: r.kb_version_id,
  kbReviewStatus: r.kb_review_status ?? null,
  facts: r.facts, assessment: r.assessment, note: r.note, status: r.status, createdBy: r.created_by, createdAt: r.created_at, closedAt: r.closed_at,
});
export const toDecisionDto = (r) => ({
  id: r.id, requestId: r.request_id, outcome: r.outcome, classificationKey: r.classification_key, effectiveFrom: r.effective_from,
  reason: r.reason, decidedBy: r.decided_by, decidedAt: r.decided_at,
});
export const toSuggestionDto = (r) => ({
  id: r.id, requestId: r.request_id, label: r.label, provider: r.provider, model: r.model,
  classificationKey: r.classification_key, rationale: r.rationale, citedClauses: r.cited_clauses, requestedBy: r.requested_by, createdAt: r.created_at,
});

/** Assess the facts with the rule set and knowledgebase version in effect on `asAt`. Nothing is stored. */
export async function assess(client, instrumentId, asAt, facts) {
  const version = (await client.query('SELECT * FROM kb.version_as_at($1, $2)', [instrumentId, asAt])).rows[0];
  if (!version) throw new ClassificationRefusedError({ code: 'version_not_in_effect', message: `No published version of this instrument is in effect on ${asAt}.` });
  const ruleSet = (await client.query('SELECT * FROM kb.rule_set_as_at($1, $2)', [instrumentId, asAt])).rows[0];
  if (!ruleSet) throw new ClassificationRefusedError({ code: 'rule_set_not_in_effect', message: `No published rule set of this instrument is in effect on ${asAt}.` });
  const content = await getVersionContent(client, version.id);
  try {
    const assessment = generateCandidates({
      criteria: ruleSet.definition.classification,
      version: { id: version.id, label: version.version_label },
      ruleSet: { id: ruleSet.id, label: ruleSet.version_label },
      content: {
        clauses: content.clauses.map(({ clause_key }) => ({ clause_key })),
        classifications: content.classifications.map(({ classification_key, title, level_ordinal }) => ({ classification_key, title, level_ordinal })),
      },
      facts,
    });
    return { version, ruleSet, assessment, clauseKeys: content.clauses.map((c) => c.clause_key) };
  } catch (err) {
    if (err instanceof CandidateError) throw new ClassificationRefusedError(err);
    throw err;
  }
}

/**
 * What an employer needs to state facts for an award on a date: the duty and
 * qualification catalogues and the classifications with criteria, from the
 * rule set in effect (published data only). `criteria` is null when the rule
 * set records none.
 */
export async function criteriaFor(client, instrumentId, asAt) {
  const version = (await client.query('SELECT * FROM kb.version_as_at($1, $2)', [instrumentId, asAt])).rows[0];
  if (!version) throw new ClassificationRefusedError({ code: 'version_not_in_effect', message: `No published version of this instrument is in effect on ${asAt}.` });
  const ruleSet = (await client.query('SELECT * FROM kb.rule_set_as_at($1, $2)', [instrumentId, asAt])).rows[0];
  if (!ruleSet) throw new ClassificationRefusedError({ code: 'rule_set_not_in_effect', message: `No published rule set of this instrument is in effect on ${asAt}.` });
  const classes = (await client.query(
    'SELECT classification_key, title, level_ordinal FROM kb.classifications WHERE instrument_version_id = $1 ORDER BY level_ordinal NULLS LAST, classification_key', [version.id])).rows;
  const c = ruleSet.definition?.classification;
  const assessed = new Set((c?.criteria ?? []).map((x) => x.classificationKey));
  return {
    version: { id: version.id, label: version.version_label, reviewStatus: version.review_status ?? null },
    ruleSet: { id: ruleSet.id, label: ruleSet.version_label },
    criteria: c?.criteria?.length ? {
      duties: (c.duties ?? []).map(({ code, description, clauseKey }) => ({ code, description, clauseKey })),
      qualifications: (c.qualifications ?? []).map(({ code, description }) => ({ code, description })),
    } : null,
    classifications: classes.map((x) => ({ classificationKey: x.classification_key, title: x.title, levelOrdinal: x.level_ordinal, hasCriteria: assessed.has(x.classification_key) })),
  };
}

export async function createRequest(client, organisationId, { employmentId, instrumentId, asAt, facts, note }) {
  const employment = (await client.query('SELECT id FROM workforce.employments WHERE organisation_id = $1 AND id = $2', [organisationId, employmentId])).rows[0];
  if (!employment) throw new ValidationError('The request is invalid.', [{ field: 'employmentId', message: 'is not an employment of this organisation' }]);
  const { version, ruleSet, assessment } = await assess(client, instrumentId, asAt, facts);
  const { rows } = await client.query(
    `INSERT INTO classification.requests (organisation_id, employment_id, instrument_id, as_at, rule_set_id, kb_version_id, facts, assessment, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9) RETURNING *`,
    [organisationId, employmentId, instrumentId, asAt, ruleSet.id, version.id, JSON.stringify(assessment.facts), JSON.stringify(assessment), note ?? null],
  );
  return { ...rows[0], kb_review_status: version.review_status };
}

export async function listRequests(client, organisationId, { employmentId, status } = {}) {
  const params = [organisationId];
  let where = 'r.organisation_id = $1';
  if (employmentId) { params.push(employmentId); where += ` AND r.employment_id = $${params.length}`; }
  if (status) { params.push(status); where += ` AND r.status = $${params.length}`; }
  return (await client.query(
    `SELECT r.*, v.review_status AS kb_review_status FROM classification.requests r LEFT JOIN kb.instrument_versions v ON v.id = r.kb_version_id
      WHERE ${where} ORDER BY r.created_at DESC LIMIT 200`, params)).rows;
}

export async function getRequest(client, organisationId, id) {
  const r = (await client.query(
    `SELECT r.*, v.review_status AS kb_review_status FROM classification.requests r LEFT JOIN kb.instrument_versions v ON v.id = r.kb_version_id
      WHERE r.organisation_id = $1 AND r.id = $2`, [organisationId, id])).rows[0];
  if (!r) throw new NotFoundError();
  const decisions = (await client.query('SELECT * FROM classification.decisions WHERE organisation_id = $1 AND request_id = $2 ORDER BY decided_at, id', [organisationId, id])).rows;
  const suggestions = (await client.query('SELECT * FROM classification.ai_suggestions WHERE organisation_id = $1 AND request_id = $2 ORDER BY created_at, id', [organisationId, id])).rows;
  return { request: r, decisions, suggestions };
}

/** Record a human decision. The database stamps the decider and closes the request when it confirms or rejects. */
export async function decide(client, organisationId, requestId, { outcome, classificationKey, effectiveFrom, reason }) {
  const r = (await client.query('SELECT status, assessment FROM classification.requests WHERE organisation_id = $1 AND id = $2', [organisationId, requestId])).rows[0];
  if (!r) throw new NotFoundError();
  if (r.status !== 'open') throw new ConflictError(`The request is ${r.status}.`);
  const confirmed = outcome === 'confirmed';
  if (confirmed) {
    const candidate = r.assessment.candidates.find((c) => c.classificationKey === classificationKey);
    if (!candidate) throw new ValidationError('The request is invalid.', [{ field: 'classificationKey', message: 'is not one of the assessed classifications' }]);
    if (candidate.outcome !== 'meets' && !reason) {
      throw new ValidationError('The request is invalid.', [{ field: 'reason', message: `is required: ${classificationKey} was assessed as ${candidate.outcome}` }]);
    }
  }
  const { rows } = await client.query(
    `INSERT INTO classification.decisions (organisation_id, request_id, outcome, classification_key, effective_from, reason)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [organisationId, requestId, outcome, confirmed ? classificationKey : null, confirmed ? effectiveFrom : null, reason ?? null],
  );
  // Investigations (ADR-0019) review progression after a confirmation.
  await recordEvent(client, {
    aggregateType: 'classification_decision', aggregateId: rows[0].id, eventType: 'classification.decided', organisationId,
    payload: { decisionId: rows[0].id, requestId, outcome },
  });
  return rows[0];
}

export async function withdrawRequest(client, organisationId, requestId) {
  const { rows } = await client.query(
    "UPDATE classification.requests SET status = 'withdrawn' WHERE organisation_id = $1 AND id = $2 AND status = 'open' RETURNING *",
    [organisationId, requestId],
  );
  if (!rows[0]) throw new ConflictError('Only an open request can be withdrawn.');
  return rows[0];
}

/** Ask the AI provider for a suggestion; validate it; store it labelled. Never creates a decision. */
export async function requestSuggestion(client, organisationId, requestId, provider) {
  if (!provider) throw new AiUnavailableError();
  const { request } = await getRequest(client, organisationId, requestId);
  if (request.status !== 'open') throw new ConflictError(`The request is ${request.status}.`);
  const ruleSet = (await client.query('SELECT definition FROM kb.rule_sets WHERE id = $1', [request.rule_set_id])).rows[0];
  const clauseKeys = (await client.query('SELECT clause_key FROM kb.clauses WHERE instrument_version_id = $1', [request.kb_version_id])).rows.map((c) => c.clause_key);
  const raw = await provider.suggestClassification(suggestionPrompt(request.assessment, ruleSet.definition.classification));
  const s = validateSuggestion(raw, { candidateKeys: request.assessment.candidates.map((c) => c.classificationKey), clauseKeys });
  const { rows } = await client.query(
    `INSERT INTO classification.ai_suggestions (organisation_id, request_id, provider, model, classification_key, rationale, cited_clauses)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [organisationId, requestId, provider.name, provider.model, s.classificationKey, s.rationale, s.citedClauses],
  );
  return rows[0];
}

export { AiOutputError, AiProviderError, AiUnavailableError };
