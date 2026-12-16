/**
 * Compliance routes (Milestone 009, ADR-0020), in an organisation's context.
 *
 *   POST /organisations/:orgId/employments/:employmentId/assessments   assess a pay period
 *   GET  /organisations/:orgId/assessments[?employmentId&status]
 *   GET  /organisations/:orgId/assessments/:id[?full=true]             findings, remediation, changes (and input/result)
 *   POST /organisations/:orgId/assessments/:id/reassess                same input, the rules in effect now
 *   POST /organisations/:orgId/assessments/:id/share                   share with the employee (ADR-0027; final)
 *   POST /organisations/:orgId/findings/:findingId/remediation         open remediation for a discrepancy
 *   POST /organisations/:orgId/remediations/:id/{start,resolve,dismiss}
 *   GET  /organisations/:orgId/remediations[?status]
 */
import { NotFoundError, ValidationError } from '#platform/errors.js';
import { created, ok } from '#platform/http/responses.js';
import { isUuid, validate } from '#platform/validation.js';
import { recordAuditEvent } from '#audit/service.js';
import { PERMISSIONS as P } from '#organisations/permissions.js';
import * as compliance from '#compliance/service.js';

const id = (v) => {
  if (!isUuid(v)) throw new NotFoundError();
  return v;
};
const MONEY = /^\d{1,10}(\.\d{1,2})?$/;

export function registerComplianceRoutes(define) {
  const org = '/api/v1/organisations/:orgId';
  const audit = (ctx, action, targetType, targetId, details) => recordAuditEvent(ctx.db, {
    action, organisationId: ctx.organisationId, actorUserId: ctx.user.id, targetType, targetId, requestId: ctx.requestId, ip: ctx.ip, details,
  });

  define({
    method: 'POST', path: `${org}/employments/:employmentId/assessments`, auth: 'organisation', permission: P.COMPLIANCE_MANAGE,
    handler: async (ctx) => {
      const body = (await ctx.body()) ?? {};
      const { shifts, payItems, publicHolidays, ...rest } = body;
      const input = validate(rest, { periodStart: { type: 'date', required: true }, periodEnd: { type: 'date', required: true } });
      if (JSON.stringify(body).length > 500_000) throw new ValidationError('The request is invalid.', [{ field: '', message: 'is too large' }]);
      const a = await compliance.createAssessment(ctx.db, ctx.organisationId, {
        employmentId: id(ctx.params.employmentId), ...input, shifts: shifts ?? [], payItems: payItems ?? [], publicHolidays: publicHolidays ?? [],
      });
      await audit(ctx, 'compliance.assessment.created', 'compliance_assessment', a.id, { employmentId: a.employment_id, overall: a.overall_category, inputSha256: a.input_sha256 });
      return created(await compliance.getAssessment(ctx.db, ctx.organisationId, a.id), `/api/v1/organisations/${ctx.organisationId}/assessments/${a.id}`);
    },
  });

  define({
    method: 'GET', path: `${org}/assessments`, auth: 'organisation', permission: P.COMPLIANCE_READ,
    handler: async (ctx) => {
      const employmentId = ctx.query.get('employmentId');
      const status = ctx.query.get('status');
      if (employmentId && !isUuid(employmentId)) throw new ValidationError('The request is invalid.', [{ field: 'employmentId', message: 'must be a UUID' }]);
      if (status && !['current', 'superseded'].includes(status)) throw new ValidationError('The request is invalid.', [{ field: 'status', message: 'must be current or superseded' }]);
      return ok(await compliance.listAssessments(ctx.db, ctx.organisationId, { employmentId, status }));
    },
  });

  define({
    method: 'GET', path: `${org}/assessments/:assessmentId`, auth: 'organisation', permission: P.COMPLIANCE_READ,
    handler: async (ctx) => ok(await compliance.getAssessment(ctx.db, ctx.organisationId, id(ctx.params.assessmentId), { full: ctx.query.get('full') === 'true' })),
  });

  define({
    method: 'POST', path: `${org}/assessments/:assessmentId/reassess`, auth: 'organisation', permission: P.COMPLIANCE_MANAGE,
    handler: async (ctx) => {
      const a = await compliance.reassess(ctx.db, ctx.organisationId, id(ctx.params.assessmentId), { trigger: 'manual_reassessment' });
      await audit(ctx, 'compliance.assessment.reassessed', 'compliance_assessment', a.id, { previousAssessmentId: a.supersedes_id, overall: a.overall_category });
      const full = await compliance.getAssessment(ctx.db, ctx.organisationId, a.id);
      // A reassessment of a shared assessment is shared by the database (0018); tell the employee.
      if (full.sharedWithEmployee) await compliance.notifyShared(ctx.db, ctx.organisationId, a.id, a.employment_id);
      return created(full);
    },
  });

  define({
    method: 'POST', path: `${org}/assessments/:assessmentId/share`, auth: 'organisation', permission: P.COMPLIANCE_MANAGE,
    handler: async (ctx) => {
      const r = await compliance.shareAssessment(ctx.db, ctx.organisationId, id(ctx.params.assessmentId));
      if (r.created) await audit(ctx, 'compliance.assessment.shared', 'compliance_assessment', r.assessment.id, { employmentId: r.assessment.employmentId });
      return r.created ? created(r.assessment) : ok(r.assessment);
    },
  });

  define({
    method: 'POST', path: `${org}/findings/:findingId/remediation`, auth: 'organisation', permission: P.COMPLIANCE_MANAGE,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), {
        amount: { type: 'string', nullable: true, pattern: MONEY, patternMessage: 'must be a decimal string with at most 2 decimal places' },
        note: { type: 'string', nullable: true, max: 4000 },
      });
      const r = await compliance.openRemediation(ctx.db, ctx.organisationId, id(ctx.params.findingId), input);
      await audit(ctx, 'compliance.remediation.opened', 'compliance_remediation', r.id, { findingId: r.finding_id, amount: r.amount });
      return created(compliance.toRemediationDto(r));
    },
  });

  for (const [action, status] of [['start', 'in_progress'], ['resolve', 'resolved'], ['dismiss', 'dismissed']]) {
    define({
      method: 'POST', path: `${org}/remediations/:remediationId/${action}`, auth: 'organisation', permission: P.COMPLIANCE_MANAGE,
      handler: async (ctx) => {
        const input = validate(await ctx.body(), {
          note: { type: 'string', nullable: true, max: 4000 },
          amount: { type: 'string', nullable: true, pattern: MONEY, patternMessage: 'must be a decimal string with at most 2 decimal places' },
        });
        const r = await compliance.moveRemediation(ctx.db, ctx.organisationId, id(ctx.params.remediationId), status, input);
        await audit(ctx, `compliance.remediation.${status}`, 'compliance_remediation', r.id, { amount: r.amount });
        return ok(compliance.toRemediationDto(r));
      },
    });
  }

  define({
    method: 'GET', path: `${org}/remediations`, auth: 'organisation', permission: P.COMPLIANCE_READ,
    handler: async (ctx) => {
      const status = ctx.query.get('status');
      if (status && !['open', 'in_progress', 'resolved', 'dismissed'].includes(status)) throw new ValidationError('The request is invalid.', [{ field: 'status', message: 'is not a status' }]);
      return ok(await compliance.listRemediations(ctx.db, ctx.organisationId, { status }));
    },
  });
}
