/**
 * Investigations (ADR-0019): compile a case, record the run with its exact
 * input, submit it to the local investigation service, poll until it
 * finishes, and record the result, trace and hashes. Runs in the worker as the
 * system actor awardwise_investigate; the API only reads and enqueues.
 *
 * Jobs:
 *   investigation.request  { organisationId, employmentId, kind, trigger, raisedByRole, raisedBy }
 *                          compile and record a run (one case per subject), then submit
 *   investigation.poll     { runId, organisationId } poll the service until the run finishes
 *   investigation.fan_out  from events: which employments a new version, draft
 *                          extraction or classification decision concerns
 */
import { createHash } from 'node:crypto';
import { enqueueJob, PermanentJobError } from '#platform/jobs.js';
import { recordEvent } from '#platform/outbox.js';
import { ServiceUnavailableError } from './client.js';
import { withInvestigateRole } from './role.js';

export { withInvestigateRole };
import { compileAwardChange, compileProgression } from './compile.js';
import { awardChangeData, confirmedClassification, employmentsOnInstrument, progressionData } from './gather.js';

export const REQUEST_JOB = 'investigation.request';
export const POLL_JOB = 'investigation.poll';
export const FAN_OUT_JOB = 'investigation.fan_out';
export const COMPLETED_EVENT = 'investigation.completed';
export const KINDS = ['award_change', 'progression'];


const sha256 = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const today = () => new Date().toISOString().slice(0, 10);

/** Compile the case for an employment, or explain why there is none. */
export async function compileFor(c, { organisationId, employmentId, kind, asAt = today() }) {
  const cls = await confirmedClassification(c, organisationId, employmentId);
  if (!cls) return { none: 'The employment has no confirmed classification, so there is nothing to investigate yet.' };
  const classificationTitle = cls.snapshot?.assessment?.candidates?.find((x) => x.classificationKey === cls.classification_key)?.title ?? cls.classification_key;
  const instrument = { code: cls.instrument_code, title: cls.instrument_title };
  if (kind === 'award_change') {
    const data = await awardChangeData(c, cls.instrument_id, asAt);
    if (!data) return { none: 'There is no newer published version or validated draft of the award to investigate.' };
    const compiled = compileAwardChange({
      employmentId, instrument, classification: { key: cls.classification_key, title: classificationTitle },
      current: data.current, observations: data.observations,
    });
    return { ...compiled, subject: `${instrument.code}|${data.target}`, title: compiled.input.scenario.title };
  }
  const data = await progressionData(c, cls.instrument_id, asAt);
  if (!data) return { none: 'The award has no published classification criteria in effect, so progression cannot be assessed.' };
  const startDate = typeof cls.employment_start === 'string' ? cls.employment_start : cls.employment_start.toISOString().slice(0, 10);
  const compiled = compileProgression({
    employmentId, employmentStart: startDate, asAt, instrument,
    decision: {
      id: cls.decision_id, decidedAt: new Date(cls.decided_at).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      classificationKey: cls.classification_key, title: classificationTitle,
      snapshotOutcome: cls.snapshot?.assessment?.candidates?.find((x) => x.classificationKey === cls.classification_key)?.outcome ?? 'possible',
    },
    criteria: data.criteria, assess: data.assess,
    facts: { duties: cls.facts?.duties, qualifications: cls.facts?.qualifications },
  });
  return { ...compiled, subject: `${instrument.code}|decision:${cls.decision_id}`, title: compiled.input.scenario.title };
}

/** Create (or reuse) the case and record a new run with its compiled input. */
export async function recordRun(c, { organisationId, employmentId, kind, trigger, raisedByRole = 'system', raisedBy = null }) {
  if (!KINDS.includes(kind)) throw new PermanentJobError(`Unknown investigation kind ${kind}.`);
  const compiled = await compileFor(c, { organisationId, employmentId, kind });
  if (compiled.none) return { skipped: compiled.none };
  const kase = (await c.query(
    `INSERT INTO investigation.cases (organisation_id, employment_id, kind, subject, title, raised_by_role, raised_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (organisation_id, employment_id, kind, subject) DO UPDATE SET title = EXCLUDED.title
     RETURNING *`,
    [organisationId, employmentId, kind, compiled.subject, compiled.title.slice(0, 500), raisedByRole, raisedByRole === 'system' ? null : raisedBy],
  )).rows[0];
  // The input as it will be stored and sent (jsonb normalises key order), so
  // AwardWise's hash and the service's hash are of the same text.
  const stored = (await c.query('SELECT $1::jsonb AS input', [JSON.stringify(compiled.input)])).rows[0].input;
  const run = (await c.query(
    `INSERT INTO investigation.runs (organisation_id, case_id, trigger, input, input_sha256, "references")
     VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb) RETURNING id`,
    [organisationId, kase.id, trigger, JSON.stringify(stored), sha256(stored), JSON.stringify(compiled.references)],
  )).rows[0];
  await c.query('UPDATE investigation.cases SET latest_run_id = $3 WHERE organisation_id = $1 AND id = $2', [organisationId, kase.id, run.id]);
  return { caseId: kase.id, runId: run.id };
}

async function submit(pool, client, config, runId, organisationId) {
  const run = await withInvestigateRole(pool, async (c) => (await c.query('SELECT id, input, status FROM investigation.runs WHERE id = $1', [runId])).rows[0]);
  if (!run || run.status !== 'pending') return { skipped: 'not pending' };
  if (!client) {
    await withInvestigateRole(pool, (c) => c.query(
      "UPDATE investigation.runs SET status = 'not_configured', error = 'No investigation service is configured (INVESTIGATION_SERVICE_URL).', completed_at = now() WHERE id = $1",
      [runId]));
    return { status: 'not_configured' };
  }
  const job = await client.submit(run.input);
  await withInvestigateRole(pool, (c) => c.query(
    "UPDATE investigation.runs SET status = 'submitted', service_job_id = $2, submitted_at = now(), submissions = submissions + 1 WHERE id = $1",
    [runId, job.id]));
  await enqueueJob(pool, { type: POLL_JOB, queue: 'investigate', payload: { runId, organisationId }, runAt: new Date(Date.now() + config.INVESTIGATION_POLL_INTERVAL_MS), maxAttempts: 5 });
  return { status: 'submitted', serviceJobId: job.id };
}

export function createRequestHandler({ config, client }) {
  return async ({ job, pool }) => {
    const p = job.payload ?? {};
    const recorded = await withInvestigateRole(pool, (c) => recordRun(c, p));
    if (recorded.skipped) return recorded;
    try {
      return { ...recorded, ...(await submit(pool, client, config, recorded.runId, p.organisationId)) };
    } catch (err) {
      if (err instanceof ServiceUnavailableError) {
        await withInvestigateRole(pool, (c) => c.query("UPDATE investigation.runs SET status = 'failed', error = $2, completed_at = now() WHERE id = $1 AND status = 'pending'", [recorded.runId, err.message.slice(0, 2000)]));
        return { ...recorded, status: 'failed', error: err.message };
      }
      throw err;
    }
  };
}

export function createPollHandler({ config, client }) {
  return async ({ job, pool }) => {
    const { runId, organisationId, polls = 0 } = job.payload ?? {};
    const run = await withInvestigateRole(pool, async (c) => (await c.query('SELECT * FROM investigation.runs WHERE id = $1', [runId])).rows[0]);
    if (!run || run.status !== 'submitted') return { skipped: 'not submitted' };
    const fail = (message) => withInvestigateRole(pool, (c) => c.query(
      "UPDATE investigation.runs SET status = 'failed', error = $2, completed_at = now() WHERE id = $1", [runId, message.slice(0, 2000)]));
    if (!client) return fail('No investigation service is configured.');
    const remote = await client.get(run.service_job_id);
    if (!remote) {
      // The service lost a queued job (restart): submit the same input again, a limited number of times.
      if (run.submissions >= 3) return fail('The investigation service lost the job three times.');
      const again = await client.submit(run.input);
      await withInvestigateRole(pool, (c) => c.query('UPDATE investigation.runs SET service_job_id = $2, submissions = submissions + 1 WHERE id = $1', [runId, again.id]));
    } else if (remote.status === 'completed') {
      if (remote.inputSha256 !== run.input_sha256) {
        // The service hashes the input it received; AwardWise hashed the same stored input. A mismatch means it ran something else.
        return fail('The service reports a different input hash than the one AwardWise recorded.');
      }
      const final = remote.result.final;
      await withInvestigateRole(pool, async (c) => {
        await c.query(
          `UPDATE investigation.runs SET status = 'completed', result = $2::jsonb, result_sha256 = $3, trace = $4::jsonb, reasoner = $5::jsonb,
                  service_version = $6, conclusion_state = $7, conclusion_hypothesis = $8, conclusion_statement = $9, headline = $10, completed_at = now()
            WHERE id = $1`,
          [runId, JSON.stringify(remote.result), remote.resultSha256, JSON.stringify(remote.trace ?? []), JSON.stringify(remote.reasoner ?? null),
            remote.service ?? null, final.state, final.hypothesis, final.statement, final.headline?.slice(0, 2000) ?? null],
        );
        await recordEvent(c, {
          aggregateType: 'investigation_run', aggregateId: runId, eventType: COMPLETED_EVENT, organisationId,
          payload: { runId, caseId: run.case_id, state: final.state },
        });
      });
      return { status: 'completed', state: final.state };
    } else if (remote.status === 'failed') {
      return fail(`The investigation did not complete: ${remote.error ?? 'unknown error'}`);
    }
    if (polls + 1 >= config.INVESTIGATION_MAX_POLLS) return fail('The investigation did not finish in time.');
    await enqueueJob(pool, { type: POLL_JOB, queue: 'investigate', payload: { runId, organisationId, polls: polls + 1 }, runAt: new Date(Date.now() + config.INVESTIGATION_POLL_INTERVAL_MS), maxAttempts: 5 });
    return { status: 'waiting', polls: polls + 1 };
  };
}

/**
 * Events → which employments to investigate. A subscriber job carries the
 * event's type and aggregate; what it concerns is read from the aggregate.
 */
export function createFanOutHandler() {
  return async ({ job, pool }) => {
    const { eventId, eventType, aggregateId } = job.payload ?? {};
    const requests = await withInvestigateRole(pool, async (c) => {
      if (eventType === 'classification.decided') {
        const d = (await c.query(
          `SELECT d.outcome, r.organisation_id, r.employment_id FROM classification.decisions d
             JOIN classification.requests r ON r.organisation_id = d.organisation_id AND r.id = d.request_id WHERE d.id = $1`, [aggregateId])).rows[0];
        return d?.outcome === 'confirmed' ? [{ organisationId: d.organisation_id, employmentId: d.employment_id, kind: 'progression', trigger: 'classification_decision' }] : [];
      }
      let instrumentId;
      let trigger = 'new_version';
      if (eventType === 'ingest.extraction_completed') {
        // Only validated drafts are visible to this role.
        instrumentId = (await c.query('SELECT instrument_id FROM ingest.extractions WHERE id = $1', [aggregateId])).rows[0]?.instrument_id;
        trigger = 'draft_extraction';
      } else {
        instrumentId = (await c.query('SELECT instrument_id FROM kb.instrument_versions WHERE id = $1', [aggregateId])).rows[0]?.instrument_id;
      }
      if (!instrumentId) return [];
      return (await employmentsOnInstrument(c, instrumentId)).map((e) => ({ organisationId: e.organisation_id, employmentId: e.employment_id, kind: 'award_change', trigger }));
    });
    for (const r of requests) {
      await enqueueJob(pool, {
        type: REQUEST_JOB, queue: 'investigate', payload: { ...r, raisedByRole: 'system' }, organisationId: r.organisationId,
        idempotencyKey: `${REQUEST_JOB}:${eventId ?? job.id}:${r.employmentId}:${r.kind}`, maxAttempts: 3,
      });
    }
    return { requested: requests.length };
  };
}
