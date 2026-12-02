/**
 * Progression routes (Milestone 010, ADR-0021), in an organisation's context.
 * Progression is movement between classifications, so it uses the
 * classification permissions.
 *
 *   GET  /organisations/:orgId/employments/:employmentId/progression[?asAt]   eligibility per path
 *   POST /organisations/:orgId/employments/:employmentId/progression/reviews  review a qualification or competency
 */
import { NotFoundError, ValidationError } from '#platform/errors.js';
import { created, ok } from '#platform/http/responses.js';
import { isUuid, isValidDate, validate } from '#platform/validation.js';
import { recordAuditEvent } from '#audit/service.js';
import { PERMISSIONS as P } from '#organisations/permissions.js';
import { addReview, progressionFor } from '#progression/service.js';

const id = (v) => {
  if (!isUuid(v)) throw new NotFoundError();
  return v;
};
const today = () => new Date().toISOString().slice(0, 10);

export function registerProgressionRoutes(define) {
  const base = '/api/v1/organisations/:orgId/employments/:employmentId/progression';

  define({
    method: 'GET', path: base, auth: 'organisation', permission: P.CLASSIFICATION_READ,
    handler: async (ctx) => {
      const asAt = ctx.query.get('asAt') ?? today();
      if (!isValidDate(asAt)) throw new ValidationError('The request is invalid.', [{ field: 'asAt', message: 'must be a date (YYYY-MM-DD)' }]);
      return ok(await progressionFor(ctx.db, ctx.organisationId, id(ctx.params.employmentId), asAt));
    },
  });

  define({
    method: 'POST', path: `${base}/reviews`, auth: 'organisation', permission: P.CLASSIFICATION_MANAGE,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), {
        asAt: { type: 'date' },
        pathId: { type: 'string', required: true, max: 64 },
        requirementId: { type: 'string', required: true, max: 64 },
        outcome: { type: 'enum', values: ['accepted', 'rejected', 'needs_more'], required: true },
        note: { type: 'string', nullable: true, max: 4000 },
        evidenceShareId: { type: 'uuid', nullable: true },
      });
      const employmentId = id(ctx.params.employmentId);
      const r = await addReview(ctx.db, ctx.organisationId, employmentId, { ...input, asAt: input.asAt ?? today() });
      await recordAuditEvent(ctx.db, {
        action: 'progression.review.recorded', organisationId: ctx.organisationId, actorUserId: ctx.user.id, targetType: 'employment', targetId: employmentId,
        requestId: ctx.requestId, ip: ctx.ip, details: { reviewId: r.id, pathId: r.path_id, requirementId: r.requirement_id, outcome: r.outcome, evidenceShareId: r.evidence_share_id },
      });
      return created({
        id: r.id, pathId: r.path_id, requirementId: r.requirement_id, outcome: r.outcome, note: r.note, evidenceShareId: r.evidence_share_id,
        reviewedBy: r.reviewed_by, reviewedAt: r.reviewed_at, ruleSetId: r.rule_set_id,
      });
    },
  });
}
