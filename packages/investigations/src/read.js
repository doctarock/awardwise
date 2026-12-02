/**
 * Reading investigations in a request's context (ADR-0019). Row Level
 * Security decides what is visible: an organisation's own cases, or the
 * employee's over a verified link. Nothing here writes.
 */
import { NotFoundError } from '#platform/errors.js';

/** Shown with every finding, to employers and employees alike. */
export const FINDING_LABEL = Object.freeze({
  kind: 'ai_assisted_investigation',
  text: 'An AI-assisted investigation of AwardWise\'s own evidence. It is a prediction, not legal advice, and it does not change anyone\'s pay.',
});

const STATE_TEXT = {
  supported: 'Supported by the evidence',
  leading: 'Leading, not yet established',
  unresolved: 'Unresolved',
};

/** The evidence a run used, each record with what it is in AwardWise and how it bore on the conclusion. */
function evidenceOf(run) {
  const final = run.result?.final;
  const support = new Set(final?.supportedBy ?? []);
  const against = new Set(final?.contradictedBy ?? []);
  const noLonger = new Map((run.result?.stages?.at(-1)?.noLongerCounted ?? []).map((x) => [x.recordId, x.reason]));
  return (run.input?.evidence?.records ?? []).map((r) => ({
    id: r.id, source: r.source.name, observedAt: r.observedAt, content: r.content, facts: r.facts,
    refersTo: run.references?.[r.id] ?? null,
    bearing: noLonger.has(r.id) ? 'no_longer_counts' : support.has(r.id) ? 'supports' : against.has(r.id) ? 'contradicts' : 'context',
    noLongerCountsBecause: noLonger.get(r.id) ?? null,
  }));
}

export function toRunDto(run, { full = false } = {}) {
  const final = run.result?.final ?? null;
  const dto = {
    id: run.id, caseId: run.case_id, trigger: run.trigger, status: run.status, requestedAt: run.requested_at, completedAt: run.completed_at,
    error: run.error,
    finding: run.status === 'completed' ? {
      label: FINDING_LABEL,
      state: run.conclusion_state, stateText: STATE_TEXT[run.conclusion_state],
      statement: run.conclusion_statement, pointsTo: final?.pointsTo ?? null, headline: run.headline,
      explanations: (run.input?.scenario?.hypotheses ?? []).map((h) => ({
        key: h.key, statement: h.statement, ruledOut: (final?.eliminated ?? []).includes(h.key), held: final?.hypothesis === h.key,
      })),
      stages: (run.result?.stages ?? []).map((s) => ({ stage: s.stage, state: s.conclusion.state, hypothesis: s.conclusion.hypothesis, changed: s.changedFromPreviousStage })),
      evidence: evidenceOf(run),
    } : null,
    audit: {
      inputSha256: run.input_sha256, resultSha256: run.result_sha256, serviceVersion: run.service_version,
      reasoner: run.reasoner, serviceJobId: run.service_job_id,
    },
  };
  if (full) Object.assign(dto, { input: run.input, result: run.result, trace: run.trace });
  return dto;
}

export const toCaseDto = (c, latest) => ({
  id: c.id, employmentId: c.employment_id, kind: c.kind, title: c.title, raisedBy: c.raised_by_role,
  createdAt: c.created_at, updatedAt: c.updated_at, latestRun: latest ? toRunDto(latest) : null,
});

export async function listCases(client, { organisationId = null, employmentId = null } = {}) {
  const params = [];
  const where = [];
  if (organisationId) { params.push(organisationId); where.push(`c.organisation_id = $${params.length}`); }
  if (employmentId) { params.push(employmentId); where.push(`c.employment_id = $${params.length}`); }
  const { rows } = await client.query(
    `SELECT c.*, row_to_json(r.*) AS latest FROM investigation.cases c
       LEFT JOIN investigation.runs r ON r.organisation_id = c.organisation_id AND r.id = c.latest_run_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY c.updated_at DESC LIMIT 200`, params);
  return rows.map((c) => toCaseDto(c, c.latest));
}

export async function getCase(client, caseId, { organisationId = null } = {}) {
  const c = (await client.query(
    `SELECT * FROM investigation.cases WHERE id = $1${organisationId ? ' AND organisation_id = $2' : ''}`,
    organisationId ? [caseId, organisationId] : [caseId])).rows[0];
  if (!c) throw new NotFoundError();
  const runs = (await client.query('SELECT * FROM investigation.runs WHERE organisation_id = $1 AND case_id = $2 ORDER BY requested_at DESC LIMIT 50', [c.organisation_id, c.id])).rows;
  return { ...toCaseDto(c, runs[0]), runs: runs.map((r) => toRunDto(r)) };
}

export async function getRun(client, caseId, runId, { organisationId = null } = {}) {
  const r = (await client.query(
    `SELECT r.* FROM investigation.runs r JOIN investigation.cases c ON c.organisation_id = r.organisation_id AND c.id = r.case_id
      WHERE r.id = $1 AND r.case_id = $2${organisationId ? ' AND r.organisation_id = $3' : ''}`,
    organisationId ? [runId, caseId, organisationId] : [runId, caseId])).rows[0];
  if (!r) throw new NotFoundError();
  return toRunDto(r, { full: true });
}
