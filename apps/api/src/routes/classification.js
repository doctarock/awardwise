/**
 * Classification routes (Milestone 008, ADR-0018), in an organisation's context.
 *
 *   POST /organisations/:orgId/classification/assess           assess facts (nothing stored)
 *   GET  /organisations/:orgId/classification/criteria         duty and qualification catalogues for an award on a date
 *   GET  /organisations/:orgId/classification-requests         list
 *   POST /organisations/:orgId/classification-requests         create (facts + pinned assessment)
 *   GET  /organisations/:orgId/classification-requests/:id     request, decisions, AI suggestions
 *   POST …/:id/decisions                                       confirm, reject or ask for evidence (a person)
 *   POST …/:id/withdraw
 *   POST …/:id/ai-suggestions                                  ask the AI provider (labelled; never a decision)
 */
import { AppError, ConflictError, NotFoundError, ValidationError } from '#platform/errors.js';
import { created, ok } from '#platform/http/responses.js';
import { isUuid, validate } from '#platform/validation.js';
import { recordAuditEvent } from '#audit/service.js';
import { PERMISSIONS as P } from '#organisations/permissions.js';
import { createAiProvider } from '#ai/suggestions.js';
import * as cls from '#classification/service.js';

const FACTS_SHAPE = {
  instrumentId: { type: 'uuid', required: true },
  asAt: { type: 'date', required: true },
};

const id = (v) => {
  if (!isUuid(v)) throw new NotFoundError();
  return v;
};

function factsOf(body) {
  const facts = body?.facts;
  if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) {
    throw new ValidationError('The request is invalid.', [{ field: 'facts', message: 'must be an object (duties, qualifications, experienceMonths)' }]);
  }
  if (JSON.stringify(facts).length > 20_000) throw new ValidationError('The request is invalid.', [{ field: 'facts', message: 'is too large' }]);
  return facts;
}

export function registerClassificationRoutes(define) {
  const org = '/api/v1/organisations/:orgId';
  const audit = (ctx, action, targetId, details) => recordAuditEvent(ctx.db, {
    action, organisationId: ctx.organisationId, actorUserId: ctx.user.id, targetType: 'classification_request', targetId, requestId: ctx.requestId, ip: ctx.ip, details,
  });

  define({
    // Side-effect free, but a POST: gated by the manage permission like other unsafe methods.
    method: 'POST', path: `${org}/classification/assess`, auth: 'organisation', permission: P.CLASSIFICATION_MANAGE,
    handler: async (ctx) => {
      const body = await ctx.body();
      const { facts: _f, ...rest } = body ?? {};
      const input = validate(rest, FACTS_SHAPE);
      const { assessment, version } = await cls.assess(ctx.db, input.instrumentId, input.asAt, factsOf(body));
      return ok({ ...assessment, kbReviewStatus: version.review_status });
    },
  });

  define({
    // The catalogues an employer states facts from (published rule data). Milestone 011.
    method: 'GET', path: `${org}/classification/criteria`, auth: 'organisation', permission: P.CLASSIFICATION_READ,
    handler: async (ctx) => {
      const input = validate({ instrumentId: ctx.query.get('instrumentId') ?? undefined, asAt: ctx.query.get('asAt') ?? undefined }, FACTS_SHAPE);
      return ok(await cls.criteriaFor(ctx.db, input.instrumentId, input.asAt));
    },
  });

  define({
    method: 'GET', path: `${org}/classification-requests`, auth: 'organisation', permission: P.CLASSIFICATION_READ,
    handler: async (ctx) => {
      const employmentId = ctx.query.get('employmentId');
      const status = ctx.query.get('status');
      if (employmentId && !isUuid(employmentId)) throw new ValidationError('The request is invalid.', [{ field: 'employmentId', message: 'must be a UUID' }]);
      if (status && !['open', 'confirmed', 'rejected', 'withdrawn'].includes(status)) throw new ValidationError('The request is invalid.', [{ field: 'status', message: 'is not a status' }]);
      return ok((await cls.listRequests(ctx.db, ctx.organisationId, { employmentId, status })).map(cls.toRequestDto));
    },
  });

  define({
    method: 'POST', path: `${org}/classification-requests`, auth: 'organisation', permission: P.CLASSIFICATION_MANAGE,
    handler: async (ctx) => {
      const body = await ctx.body();
      const { facts: _f, ...rest } = body ?? {};
      const input = validate(rest, { ...FACTS_SHAPE, employmentId: { type: 'uuid', required: true }, note: { type: 'string', nullable: true, max: 2000 } });
      const r = await cls.createRequest(ctx.db, ctx.organisationId, { ...input, facts: factsOf(body) });
      await audit(ctx, 'classification.request.created', r.id, { employmentId: r.employment_id, ruleSetId: r.rule_set_id, versionId: r.kb_version_id, ambiguous: r.assessment.ambiguous });
      return created(cls.toRequestDto(r), `/api/v1/organisations/${ctx.organisationId}/classification-requests/${r.id}`);
    },
  });

  define({
    method: 'GET', path: `${org}/classification-requests/:requestId`, auth: 'organisation', permission: P.CLASSIFICATION_READ,
    handler: async (ctx) => {
      const { request, decisions, suggestions } = await cls.getRequest(ctx.db, ctx.organisationId, id(ctx.params.requestId));
      return ok({ request: cls.toRequestDto(request), decisions: decisions.map(cls.toDecisionDto), aiSuggestions: suggestions.map(cls.toSuggestionDto) });
    },
  });

  define({
    method: 'POST', path: `${org}/classification-requests/:requestId/decisions`, auth: 'organisation', permission: P.CLASSIFICATION_MANAGE,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), {
        outcome: { type: 'enum', values: ['confirmed', 'rejected', 'needs_evidence'], required: true },
        classificationKey: { type: 'string', max: 100 },
        effectiveFrom: { type: 'date' },
        reason: { type: 'string', nullable: true, max: 2000 },
      });
      const problems = [];
      if (input.outcome === 'confirmed' && !input.classificationKey) problems.push({ field: 'classificationKey', message: 'is required to confirm' });
      if (input.outcome === 'confirmed' && !input.effectiveFrom) problems.push({ field: 'effectiveFrom', message: 'is required to confirm' });
      if (input.outcome !== 'confirmed' && !input.reason) problems.push({ field: 'reason', message: 'is required to reject or ask for evidence' });
      if (problems.length) throw new ValidationError('The request is invalid.', problems);
      const d = await cls.decide(ctx.db, ctx.organisationId, id(ctx.params.requestId), input);
      await audit(ctx, `classification.request.${d.outcome}`, d.request_id, { decisionId: d.id, classificationKey: d.classification_key });
      return created(cls.toDecisionDto(d));
    },
  });

  define({
    method: 'POST', path: `${org}/classification-requests/:requestId/withdraw`, auth: 'organisation', permission: P.CLASSIFICATION_MANAGE,
    handler: async (ctx) => {
      const r = await cls.withdrawRequest(ctx.db, ctx.organisationId, id(ctx.params.requestId));
      await audit(ctx, 'classification.request.withdrawn', r.id);
      return ok(cls.toRequestDto(r));
    },
  });

  define({
    method: 'POST', path: `${org}/classification-requests/:requestId/ai-suggestions`, auth: 'organisation', permission: P.CLASSIFICATION_MANAGE,
    handler: async (ctx) => {
      try {
        const s = await cls.requestSuggestion(ctx.db, ctx.organisationId, id(ctx.params.requestId), createAiProvider(ctx.config));
        await audit(ctx, 'classification.ai_suggestion.created', s.request_id, { suggestionId: s.id, provider: s.provider, model: s.model });
        return created(cls.toSuggestionDto(s));
      } catch (err) {
        if (err instanceof cls.AiUnavailableError) throw new ConflictError(err.message);
        if (err instanceof cls.AiOutputError) throw new AppError('ai_output_rejected', err.message, { status: 502, details: err.problems });
        if (err instanceof cls.AiProviderError) throw new AppError('ai_provider_failed', err.message, { status: 502 });
        throw err;
      }
    },
  });
}
