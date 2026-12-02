/**
 * Rule set routes (Milestone 006, ADR-0017). AwardWise staff only.
 *
 *   /api/v1/admin/instruments/:instrumentId/rule-sets   list, create a draft
 *   /api/v1/admin/rule-sets/:ruleSetId                  get, edit a draft
 *   /api/v1/admin/rule-sets/:ruleSetId/{submit,return,publish,withdraw}
 *   /api/v1/admin/rule-sets/:ruleSetId/evaluate         try a rule set (e.g. a draft under review)
 *   /api/v1/admin/instruments/:instrumentId/evaluate    evaluate with what is published
 *
 * Publication is four-eyes and published rule sets are immutable (database
 * guard). Evaluation is a pure calculation: nothing is stored.
 */
import { ConflictError, NotFoundError, ValidationError } from '#platform/errors.js';
import { accepted, created, ok } from '#platform/http/responses.js';
import { enqueueJob } from '#platform/jobs.js';
import { isUuid, validate } from '#platform/validation.js';
import { recordAuditEvent } from '#audit/service.js';
import { PLATFORM_PERMISSIONS as PP } from '#knowledgebase/platform-roles.js';
import * as kb from '#knowledgebase/service.js';
import * as rules from '#rules/service.js';
import { generateBaseRules } from '#rules/generate.js';
import { GENERATE_BASE_RULES_JOB, RULES_QUEUE } from '#ingest/base-rules.js';

const A = '/api/v1/admin';
const RULE_SET_SHAPE = {
  versionLabel: { type: 'string', required: true, max: 200 },
  effectiveFrom: { type: 'date', required: true },
  effectiveTo: { type: 'date', nullable: true },
  changeSummary: { type: 'string', nullable: true, max: 5000 },
};

const id = (v) => {
  if (!isUuid(v)) throw new NotFoundError();
  return v;
};
const audit = (ctx, action, targetId, details) => recordAuditEvent(ctx.db, {
  action, actorUserId: ctx.user.id, targetType: 'kb_rule_set', targetId, requestId: ctx.requestId, ip: ctx.ip, details,
});

function withDefinition(body, { partial = false } = {}) {
  const { definition, ...rest } = body ?? {};
  const input = validate(rest, RULE_SET_SHAPE, { partial });
  if (definition !== undefined || !partial) {
    if (definition === null || typeof definition !== 'object' || Array.isArray(definition)) {
      throw new ValidationError('The request is invalid.', [{ field: 'definition', message: 'must be an object' }]);
    }
    if (JSON.stringify(definition).length > 200_000) throw new ValidationError('The request is invalid.', [{ field: 'definition', message: 'is too large' }]);
    input.definition = definition;
  }
  if (input.effectiveFrom && input.effectiveTo && input.effectiveTo <= input.effectiveFrom) {
    throw new ValidationError('The request is invalid.', [{ field: 'effectiveTo', message: 'must be after effectiveFrom' }]);
  }
  return input;
}

function evaluationInput(body) {
  const input = body?.input;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('The request is invalid.', [{ field: 'input', message: 'must be an object with employee and shifts' }]);
  }
  return input;
}

export function registerRuleRoutes(define) {
  define({
    method: 'GET', path: `${A}/instruments/:instrumentId/rule-sets`, auth: 'platform', permission: PP.KB_READ,
    handler: async (ctx) => ok((await rules.listRuleSets(ctx.db, id(ctx.params.instrumentId))).map(rules.toRuleSetDto)),
  });

  define({
    method: 'POST', path: `${A}/instruments/:instrumentId/rule-sets`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const inst = await kb.getInstrument(ctx.db, id(ctx.params.instrumentId));
      if (!inst) throw new NotFoundError();
      const ruleSet = await rules.createRuleSet(ctx.db, inst.id, withDefinition(await ctx.body()));
      await audit(ctx, 'kb.rule_set.created', ruleSet.id, { instrumentId: inst.id, definitionSha256: ruleSet.definition_sha256 });
      return created(rules.toRuleSetDto(ruleSet));
    },
  });

  define({
    method: 'GET', path: `${A}/rule-sets/:ruleSetId`, auth: 'platform', permission: PP.KB_READ,
    handler: async (ctx) => {
      const r = await rules.getRuleSet(ctx.db, id(ctx.params.ruleSetId));
      if (!r) throw new NotFoundError();
      return ok(rules.toRuleSetDto(r));
    },
  });

  define({
    method: 'PATCH', path: `${A}/rule-sets/:ruleSetId`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const input = withDefinition(await ctx.body(), { partial: true });
      const r = await rules.updateDraftRuleSet(ctx.db, id(ctx.params.ruleSetId), input);
      await audit(ctx, 'kb.rule_set.updated', r.id, { fields: Object.keys(input), definitionSha256: r.definition_sha256 });
      return ok(rules.toRuleSetDto(r));
    },
  });

  define({
    method: 'POST', path: `${A}/rule-sets/:ruleSetId/submit`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const r = await rules.submitRuleSet(ctx.db, id(ctx.params.ruleSetId));
      await audit(ctx, 'kb.rule_set.submitted', r.id, { definitionSha256: r.definition_sha256 });
      return ok(rules.toRuleSetDto(r));
    },
  });

  define({
    method: 'POST', path: `${A}/rule-sets/:ruleSetId/return`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const r = await rules.returnRuleSetToDraft(ctx.db, id(ctx.params.ruleSetId));
      await audit(ctx, 'kb.rule_set.returned', r.id);
      return ok(rules.toRuleSetDto(r));
    },
  });

  define({
    method: 'POST', path: `${A}/rule-sets/:ruleSetId/publish`, auth: 'platform', permission: PP.KB_PUBLISH,
    handler: async (ctx) => {
      const { ruleSet, superseded } = await rules.publishRuleSet(ctx.db, id(ctx.params.ruleSetId));
      await audit(ctx, 'kb.rule_set.published', ruleSet.id, { instrumentId: ruleSet.instrument_id, supersededRuleSetId: superseded, definitionSha256: ruleSet.definition_sha256 });
      return ok({ ruleSet: rules.toRuleSetDto(ruleSet), supersededRuleSetId: superseded });
    },
  });

  define({
    method: 'POST', path: `${A}/rule-sets/:ruleSetId/withdraw`, auth: 'platform', permission: PP.KB_PUBLISH,
    handler: async (ctx) => {
      const { reason } = validate(await ctx.body(), { reason: { type: 'string', required: true, max: 2000 } });
      const r = await rules.withdrawRuleSet(ctx.db, id(ctx.params.ruleSetId), reason);
      await audit(ctx, 'kb.rule_set.withdrawn', r.id);
      return ok(rules.toRuleSetDto(r));
    },
  });

  define({
    // POST (the input is a body) but side-effect free; gated like other unsafe methods (route catalogue invariant).
    method: 'POST', path: `${A}/rule-sets/:ruleSetId/evaluate`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const r = await rules.getRuleSet(ctx.db, id(ctx.params.ruleSetId));
      if (!r) throw new NotFoundError();
      const result = await rules.evaluateShifts(ctx.db, r.instrument_id, evaluationInput(await ctx.body()), { ruleSetId: r.id });
      return ok({ ...result, kbReviewStatus: await kb.reviewStatusOf(ctx.db, result.version?.id), ruleSetReviewStatus: await rules.ruleSetReviewStatusOf(ctx.db, result.ruleSet?.id) });
    },
  });

  define({
    method: 'POST', path: `${A}/instruments/:instrumentId/evaluate`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const result = await rules.evaluateShifts(ctx.db, id(ctx.params.instrumentId), evaluationInput(await ctx.body()));
      return ok({ ...result, kbReviewStatus: await kb.reviewStatusOf(ctx.db, result.version?.id), ruleSetReviewStatus: await rules.ruleSetReviewStatusOf(ctx.db, result.ruleSet?.id) });
    },
  });

  // ---------------------------------------------------------------- generated base rules (ADR-0023)

  define({
    method: 'POST', path: `${A}/rule-sets/:ruleSetId/review`, auth: 'platform', permission: PP.KB_PUBLISH,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), { note: { type: 'string', nullable: true, max: 2000 } });
      const r = await rules.reviewRuleSet(ctx.db, id(ctx.params.ruleSetId), input);
      await audit(ctx, 'kb.rule_set.reviewed', r.id, { instrumentId: r.instrument_id });
      return ok(rules.toRuleSetDto(r));
    },
  });

  define({
    // What the generator makes of a version: the definition and every gap. Nothing is stored.
    method: 'GET', path: `${A}/versions/:versionId/base-rules`, auth: 'platform', permission: PP.KB_READ,
    handler: async (ctx) => {
      const v = await kb.getVersion(ctx.db, id(ctx.params.versionId));
      if (!v) throw new NotFoundError();
      return ok(generateBaseRules({ version: { id: v.id, label: v.version_label }, content: await kb.getVersionContent(ctx.db, v.id) }));
    },
  });

  define({
    // Generate and publish (unreviewed) now, e.g. for a version published before generation existed. The worker does it.
    method: 'POST', path: `${A}/versions/:versionId/base-rules`, auth: 'platform', permission: PP.KB_EDIT,
    handler: async (ctx) => {
      const v = await kb.getVersion(ctx.db, id(ctx.params.versionId));
      if (!v) throw new NotFoundError();
      if (v.status !== 'published') throw new ConflictError('Base rules are generated only for the published version.');
      const { job } = await enqueueJob(ctx.db, { type: GENERATE_BASE_RULES_JOB, queue: RULES_QUEUE, payload: { versionId: v.id }, idempotencyKey: `base-rules:${v.id}:${Date.now()}`, maxAttempts: 3 });
      await audit(ctx, 'kb.rule_set.generation_requested', v.id, { versionId: v.id });
      return accepted({ jobId: job.id });
    },
  });
}
