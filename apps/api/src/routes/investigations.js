/**
 * Investigation routes (ADR-0019).
 *
 * Employers (organisation context):
 *   GET  /organisations/:orgId/investigations[?employmentId]          cases with their latest finding
 *   GET  /organisations/:orgId/investigations/:caseId                 a case and its runs
 *   GET  /organisations/:orgId/investigations/:caseId/runs/:runId     a run in full: input, result, trace, hashes
 *   POST /organisations/:orgId/employments/:employmentId/investigations { kind }   request one (202)
 * Employees (their own employments, over a verified link):
 *   GET  /me/investigations, GET /me/investigations/:caseId, GET /me/investigations/:caseId/runs/:runId
 *   POST /me/employment-links/:linkId/questions { kind, employmentId }   raise a question (202)
 *
 * The work itself runs in the worker (investigation.request); requests are
 * de-duplicated per employment, kind and day.
 */
import { NotFoundError, ValidationError } from '#platform/errors.js';
import { enqueueJob } from '#platform/jobs.js';
import { accepted, ok } from '#platform/http/responses.js';
import { isUuid, validate } from '#platform/validation.js';
import { recordAuditEvent } from '#audit/service.js';
import { PERMISSIONS as P } from '#organisations/permissions.js';
import { REQUEST_JOB, KINDS } from '#investigations/service.js';
import { getCase, getRun, listCases } from '#investigations/read.js';

const id = (v) => {
  if (!isUuid(v)) throw new NotFoundError();
  return v;
};

export function registerInvestigationRoutes(define) {
  const org = '/api/v1/organisations/:orgId';

  define({
    method: 'GET', path: `${org}/investigations`, auth: 'organisation', permission: P.INVESTIGATIONS_READ,
    handler: async (ctx) => {
      const employmentId = ctx.query.get('employmentId');
      if (employmentId && !isUuid(employmentId)) throw new ValidationError('The request is invalid.', [{ field: 'employmentId', message: 'must be a UUID' }]);
      return ok(await listCases(ctx.db, { organisationId: ctx.organisationId, employmentId }));
    },
  });

  define({
    method: 'GET', path: `${org}/investigations/:caseId`, auth: 'organisation', permission: P.INVESTIGATIONS_READ,
    handler: async (ctx) => ok(await getCase(ctx.db, id(ctx.params.caseId), { organisationId: ctx.organisationId })),
  });

  define({
    method: 'GET', path: `${org}/investigations/:caseId/runs/:runId`, auth: 'organisation', permission: P.INVESTIGATIONS_READ,
    handler: async (ctx) => ok(await getRun(ctx.db, id(ctx.params.caseId), id(ctx.params.runId), { organisationId: ctx.organisationId })),
  });

  define({
    method: 'POST', path: `${org}/employments/:employmentId/investigations`, auth: 'organisation', permission: P.INVESTIGATIONS_MANAGE,
    handler: async (ctx) => {
      const { kind } = validate(await ctx.body(), { kind: { type: 'enum', values: KINDS, required: true } });
      const employmentId = id(ctx.params.employmentId);
      const e = (await ctx.db.query('SELECT id FROM workforce.employments WHERE organisation_id = $1 AND id = $2', [ctx.organisationId, employmentId])).rows[0];
      if (!e) throw new NotFoundError();
      await enqueueJob(ctx.db, {
        type: REQUEST_JOB, queue: 'investigate', organisationId: ctx.organisationId, maxAttempts: 3,
        payload: { organisationId: ctx.organisationId, employmentId, kind, trigger: 'employer_request', raisedByRole: 'employer', raisedBy: ctx.user.id },
        idempotencyKey: `${REQUEST_JOB}:employer:${employmentId}:${kind}:${new Date().toISOString().slice(0, 10)}`,
      });
      await recordAuditEvent(ctx.db, {
        action: 'investigation.requested', organisationId: ctx.organisationId, actorUserId: ctx.user.id, targetType: 'employment', targetId: employmentId,
        requestId: ctx.requestId, ip: ctx.ip, details: { kind },
      });
      return accepted({ queued: true, kind, employmentId });
    },
  });

  define({
    method: 'GET', path: '/api/v1/me/investigations', auth: 'user',
    handler: async (ctx) => ok(await listCases(ctx.db)),
  });

  define({
    method: 'GET', path: '/api/v1/me/investigations/:caseId', auth: 'user',
    handler: async (ctx) => ok(await getCase(ctx.db, id(ctx.params.caseId))),
  });

  define({
    method: 'GET', path: '/api/v1/me/investigations/:caseId/runs/:runId', auth: 'user',
    handler: async (ctx) => ok(await getRun(ctx.db, id(ctx.params.caseId), id(ctx.params.runId))),
  });

  define({
    method: 'POST', path: '/api/v1/me/employment-links/:linkId/questions', auth: 'user',
    handler: async (ctx) => {
      const input = validate(await ctx.body(), { kind: { type: 'enum', values: KINDS, required: true }, employmentId: { type: 'uuid', required: true } });
      // The person's own verified link, and an employment of that employee record (RLS: self-access over a verified link).
      const row = (await ctx.db.query(
        `SELECT l.organisation_id, e.id AS employment_id FROM workforce.employment_links l
           JOIN workforce.employments e ON e.organisation_id = l.organisation_id AND e.employee_record_id = l.employee_record_id
          WHERE l.id = $1 AND l.user_id = $2 AND l.status = 'verified' AND e.id = $3`,
        [id(ctx.params.linkId), ctx.user.id, input.employmentId])).rows[0];
      if (!row) throw new NotFoundError();
      await enqueueJob(ctx.db, {
        type: REQUEST_JOB, queue: 'investigate', organisationId: row.organisation_id, maxAttempts: 3,
        payload: { organisationId: row.organisation_id, employmentId: row.employment_id, kind: input.kind, trigger: 'employee_question', raisedByRole: 'employee', raisedBy: ctx.user.id },
        idempotencyKey: `${REQUEST_JOB}:employee:${row.employment_id}:${input.kind}:${new Date().toISOString().slice(0, 10)}`,
      });
      await recordAuditEvent(ctx.db, {
        // No organisation context: an employee acts as themselves (as the other /me routes do).
        action: 'investigation.question_raised', organisationId: null, actorUserId: ctx.user.id, targetType: 'employment', targetId: row.employment_id,
        requestId: ctx.requestId, ip: ctx.ip, details: { kind: input.kind, organisationId: row.organisation_id },
      });
      return accepted({ queued: true, kind: input.kind, employmentId: row.employment_id });
    },
  });
}
