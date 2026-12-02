/**
 * Worker module for compliance (ADR-0020): reassess current assessments when
 * the rules covering their period change (a version or rule set published).
 */
import { enqueueJob } from '#platform/jobs.js';
import { withComplianceRole } from './role.js';
import { reassess, staleAssessments } from './service.js';

export const COMPLIANCE_QUEUE = 'compliance';
export const RULE_CHANGE_JOB = 'compliance.rule_change';
export const REASSESS_JOB = 'compliance.reassess';

export function createComplianceModule() {
  return {
    jobHandlers: {
      // A subscriber job carries the event type and its aggregate (a version or a rule set).
      [RULE_CHANGE_JOB]: async ({ job, pool }) => {
        const { eventId, eventType, aggregateId } = job.payload ?? {};
        const stale = await withComplianceRole(pool, async (c) => {
          const table = eventType === 'kb.rule_set_published' ? 'kb.rule_sets' : 'kb.instrument_versions';
          const instrumentId = (await c.query(`SELECT instrument_id FROM ${table} WHERE id = $1`, [aggregateId])).rows[0]?.instrument_id;
          return instrumentId ? staleAssessments(c, instrumentId) : [];
        });
        for (const s of stale) {
          await enqueueJob(pool, {
            type: REASSESS_JOB, queue: COMPLIANCE_QUEUE, organisationId: s.organisationId, payload: s, maxAttempts: 3,
            idempotencyKey: `${REASSESS_JOB}:${eventId ?? job.id}:${s.assessmentId}`,
          });
        }
        return { stale: stale.length };
      },
      [REASSESS_JOB]: async ({ job, pool }) => {
        const { organisationId, assessmentId } = job.payload ?? {};
        return withComplianceRole(pool, async (c) => {
          const current = (await c.query("SELECT status FROM compliance.assessments WHERE organisation_id = $1 AND id = $2", [organisationId, assessmentId])).rows[0];
          if (current?.status !== 'current') return { skipped: 'no longer current' };
          const created = await reassess(c, organisationId, assessmentId, { trigger: 'rule_change' });
          return { assessmentId: created.id, overall: created.overall_category };
        });
      },
    },
    jobQueues: { [RULE_CHANGE_JOB]: COMPLIANCE_QUEUE, [REASSESS_JOB]: COMPLIANCE_QUEUE },
    subscriptions: {
      'kb.version_published': [RULE_CHANGE_JOB],
      'kb.version_auto_published': [RULE_CHANGE_JOB],
      'kb.rule_set_published': [RULE_CHANGE_JOB],
    },
  };
}
