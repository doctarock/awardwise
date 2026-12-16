/**
 * The employee portal's API (Milestone 012, ADR-0027).
 *
 * The person (user context only; what they see of an employer is decided by RLS over a verified link):
 *   GET  /me/dashboard[?asAt]
 *   GET  /me/employments                                       employments over verified links
 *   GET  /me/employments/:employmentId[?asAt]                  record, employment, classification history
 *   GET  /me/employments/:employmentId/entitlements[?asAt]     what the award says, for the classification in force
 *   GET  /me/employments/:employmentId/progression[?asAt]      eligibility (ADR-0021)
 *   GET  /me/assessments[?employmentId&status]                 pay checks the employer shared
 *   GET  /me/assessments/:assessmentId
 *   POST /me/employment-links/:linkId/disputes                 raise a dispute
 *   GET  /me/disputes, POST /me/disputes/:disputeId/withdraw
 *   GET  /me/reports/my-records.json, /me/reports/employments.csv, /me/reports/pay-checks.csv
 * The employer:
 *   GET  /organisations/:orgId/disputes[?status]               (employees.read)
 *   POST /organisations/:orgId/disputes/:disputeId/resolve     (employees.manage) { outcome, response }
 *
 * Nothing here lets an employee change an employer's record: their only
 * writes are disputes (and withdrawing their own), which the database guards.
 */
import { ConflictError, NotFoundError, ValidationError } from '#platform/errors.js';
import { attachment, created, ok } from '#platform/http/responses.js';
import { isUuid, isValidDate, validate } from '#platform/validation.js';
import { toCsv } from '#platform/csv.js';
import { recordAuditEvent } from '#audit/service.js';
import { PERMISSIONS as P } from '#organisations/permissions.js';
import { listMyLinks, listMyChangeRequests, toChangeRequestDto } from '#workforce/links.js';
import { listEvidence, listMyShares, listQualifications, toEvidenceDto, toQualificationDto, toShareDto } from '#personal/service.js';
import {
  classificationHistory, classificationOn, getMyAssessment, listMyAssessments, listMyEmployments, myDashboard, myEmploymentDetail, myEntitlements,
  myProgression, toMyEmploymentDto,
} from '#employee/service.js';
import {
  DISPUTE_OUTCOMES, DISPUTE_STATUSES, DISPUTE_SUBJECTS, listDisputes, listMyDisputes, raiseDispute, resolveDispute, toDisputeDto, toMyDisputeDto, withdrawDispute,
} from '#employee/disputes.js';

const id = (v) => {
  if (!isUuid(v)) throw new NotFoundError();
  return v;
};
const today = () => new Date().toISOString().slice(0, 10);
const CSV_TYPE = 'text/csv; charset=utf-8';

function asAtOf(ctx) {
  const asAt = ctx.query.get('asAt') ?? today();
  if (!isValidDate(asAt)) throw new ValidationError('The request is invalid.', [{ field: 'asAt', message: 'must be a date (YYYY-MM-DD)' }]);
  return asAt;
}
const queryEnum = (ctx, name, values) => {
  const v = ctx.query.get(name);
  if (v && !values.includes(v)) throw new ValidationError('The request is invalid.', [{ field: name, message: `must be one of: ${values.join(', ')}` }]);
  return v || null;
};

const DISPUTE_SHAPE = {
  subject: { type: 'enum', values: DISPUTE_SUBJECTS, required: true },
  employmentId: { type: 'uuid', nullable: true },
  assessmentId: { type: 'uuid', nullable: true },
  periodStart: { type: 'date', nullable: true },
  periodEnd: { type: 'date', nullable: true },
  statement: { type: 'string', required: true, max: 4000 },
};
const RESOLVE_SHAPE = {
  outcome: { type: 'enum', values: DISPUTE_OUTCOMES, required: true },
  response: { type: 'string', required: true, max: 4000 },
};

export function registerEmployeeRoutes(define) {
  const me = '/api/v1/me';
  const org = '/api/v1/organisations/:orgId';
  const audit = (ctx, action, targetType, targetId, details) => recordAuditEvent(ctx.db, {
    action, organisationId: ctx.organisationId ?? null, actorUserId: ctx.user.id, targetType, targetId, requestId: ctx.requestId, ip: ctx.ip, details,
  });

  // ================================================================ the person

  define({
    method: 'GET', path: `${me}/dashboard`, auth: 'user',
    handler: async (ctx) => ok(await myDashboard(ctx.db, asAtOf(ctx))),
  });

  define({
    method: 'GET', path: `${me}/employments`, auth: 'user',
    handler: async (ctx) => {
      const asAt = asAtOf(ctx);
      const out = [];
      for (const e of await listMyEmployments(ctx.db)) {
        out.push({ ...toMyEmploymentDto(e), classification: classificationOn(await classificationHistory(ctx.db, e), asAt) });
      }
      return ok(out);
    },
  });

  define({
    method: 'GET', path: `${me}/employments/:employmentId`, auth: 'user',
    handler: async (ctx) => ok(await myEmploymentDetail(ctx.db, id(ctx.params.employmentId), asAtOf(ctx))),
  });

  define({
    method: 'GET', path: `${me}/employments/:employmentId/entitlements`, auth: 'user',
    handler: async (ctx) => ok(await myEntitlements(ctx.db, id(ctx.params.employmentId), asAtOf(ctx))),
  });

  define({
    method: 'GET', path: `${me}/employments/:employmentId/progression`, auth: 'user',
    handler: async (ctx) => ok(await myProgression(ctx.db, id(ctx.params.employmentId), asAtOf(ctx))),
  });

  define({
    method: 'GET', path: `${me}/assessments`, auth: 'user',
    handler: async (ctx) => {
      const employmentId = ctx.query.get('employmentId');
      if (employmentId && !isUuid(employmentId)) throw new ValidationError('The request is invalid.', [{ field: 'employmentId', message: 'must be a UUID' }]);
      return ok(await listMyAssessments(ctx.db, { employmentId, status: queryEnum(ctx, 'status', ['current', 'superseded']) }));
    },
  });

  define({
    method: 'GET', path: `${me}/assessments/:assessmentId`, auth: 'user',
    handler: async (ctx) => ok(await getMyAssessment(ctx.db, id(ctx.params.assessmentId))),
  });

  define({
    method: 'POST', path: `${me}/employment-links/:linkId/disputes`, auth: 'user',
    handler: async (ctx) => {
      const input = validate(await ctx.body(), DISPUTE_SHAPE);
      if (input.assessmentId && !input.employmentId) {
        throw new ValidationError('The request is invalid.', [{ field: 'employmentId', message: 'is required with assessmentId' }]);
      }
      if (input.periodStart && input.periodEnd && input.periodEnd < input.periodStart) {
        throw new ValidationError('The request is invalid.', [{ field: 'periodEnd', message: 'must not be before periodStart' }]);
      }
      if (!input.statement.trim()) throw new ValidationError('The request is invalid.', [{ field: 'statement', message: 'is required' }]);
      let d;
      try {
        d = await raiseDispute(ctx.db, id(ctx.params.linkId), input);
      } catch (err) {
        // The guard refuses an employment or assessment that is not the person's own (or not shared with them).
        if (err.code === '23514' || err.code === '23503') throw new ValidationError('The request is invalid.', [{ field: input.assessmentId ? 'assessmentId' : 'employmentId', message: 'is not one of yours' }]);
        throw err;
      }
      await audit(ctx, 'dispute.raised', 'dispute', d.id, { organisationId: d.organisation_id, subject: d.subject });
      return created(toMyDisputeDto(d));
    },
  });

  define({
    method: 'GET', path: `${me}/disputes`, auth: 'user',
    handler: async (ctx) => ok((await listMyDisputes(ctx.db)).map(toMyDisputeDto)),
  });

  define({
    method: 'POST', path: `${me}/disputes/:disputeId/withdraw`, auth: 'user',
    handler: async (ctx) => {
      let d;
      try {
        d = await withdrawDispute(ctx.db, id(ctx.params.disputeId));
      } catch (err) {
        if (err.code === '55000') throw new ConflictError('This dispute is already closed.');
        throw err;
      }
      await audit(ctx, 'dispute.withdrawn', 'dispute', d.id, { organisationId: d.organisation_id });
      return ok(toMyDisputeDto(d));
    },
  });

  // ---------------------------------------------------------------- the person's reports

  define({
    method: 'GET', path: `${me}/reports/my-records.json`, auth: 'user',
    handler: async (ctx) => {
      const asAt = today();
      const user = (await ctx.db.query('SELECT display_name, email, email_verified_at, created_at FROM identity.users WHERE id = app.current_user_id()')).rows[0];
      const employments = await listMyEmployments(ctx.db);
      const employers = [];
      for (const l of await listMyLinks(ctx.db)) {
        const mine = employments.filter((e) => e.link_id === l.id);
        const detail = [];
        for (const e of mine) detail.push(await myEmploymentDetail(ctx.db, e.id, asAt));
        employers.push({
          organisationName: l.organisation_name, linkStatus: l.status, claimedAt: l.claimed_at, decidedAt: l.decided_at, closedAt: l.closed_at,
          employments: detail,
          sharedPayChecks: l.status === 'verified' ? (await listMyAssessments(ctx.db)).filter((a) => mine.some((e) => e.id === a.employmentId)) : [],
        });
      }
      const shares = await listMyShares(ctx.db);
      const body = {
        format: 'awardwise.my-records/1',
        exportedAt: new Date().toISOString(),
        note: 'Your records in AwardWise: your account, what your employers keep about your employment and share with you, and your own qualifications and evidence (metadata only; download files from the evidence page).',
        account: { displayName: user.display_name, email: user.email, emailVerifiedAt: user.email_verified_at, createdAt: user.created_at },
        employers,
        correctionRequests: (await listMyChangeRequests(ctx.db)).map(toChangeRequestDto).map(({ requestedBy: _r, resolvedBy: _b, requester: _q, ...rest }) => rest),
        disputes: (await listMyDisputes(ctx.db)).map(toMyDisputeDto),
        qualifications: (await listQualifications(ctx.db, { includeArchived: true })).map(toQualificationDto),
        evidence: (await listEvidence(ctx.db, { includeArchived: true })).map((i) => ({ ...toEvidenceDto(i), shares: shares.filter((s) => s.evidence_item_id === i.id).map(toShareDto) })),
      };
      await audit(ctx, 'report.exported', 'user', ctx.user.id, { report: 'my-records' });
      return attachment(`${JSON.stringify(body, null, 2)}\n`, 'application/json; charset=utf-8', `awardwise-my-records-${asAt}.json`);
    },
  });

  define({
    method: 'GET', path: `${me}/reports/employments.csv`, auth: 'user',
    handler: async (ctx) => {
      const asAt = today();
      const rows = [];
      for (const e of await listMyEmployments(ctx.db)) {
        const history = await classificationHistory(ctx.db, e);
        const current = classificationOn(history, asAt);
        rows.push([e.organisation_name, e.employee_number, e.position_title, e.employment_type, e.engagement, e.start_date, e.end_date, e.workplace_name,
          current?.award.code, current?.classificationTitle ?? current?.classificationKey, current?.effectiveFrom]);
      }
      const csv = toCsv(['employer', 'employee_number', 'position_title', 'employment_type', 'engagement', 'start_date', 'end_date', 'workplace', 'award', 'classification', 'classified_from'],
        rows.map((r) => r.map((v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v))));
      await audit(ctx, 'report.exported', 'user', ctx.user.id, { report: 'my-employments', rows: rows.length });
      return attachment(csv, CSV_TYPE, `awardwise-my-employments-${asAt}.csv`);
    },
  });

  define({
    method: 'GET', path: `${me}/reports/pay-checks.csv`, auth: 'user',
    handler: async (ctx) => {
      const list = await listMyAssessments(ctx.db);
      const csv = toCsv(['employer', 'period_start', 'period_end', 'status', 'result', 'minimum_calculated', 'paid', 'difference', 'award_data_reviewed', 'shared_at'],
        list.map((a) => [a.organisationName, a.periodStart, a.periodEnd, a.status, a.overall, a.expectedTotal, a.paidTotal, a.difference,
          a.kbReviewStatus === 'unreviewed' || a.ruleSetReviewStatus === 'unreviewed' ? 'no (provisional)' : 'yes', new Date(a.sharedAt).toISOString()]));
      await audit(ctx, 'report.exported', 'user', ctx.user.id, { report: 'my-pay-checks', rows: list.length });
      return attachment(csv, CSV_TYPE, `awardwise-my-pay-checks-${today()}.csv`);
    },
  });

  // ================================================================ the employer

  define({
    method: 'GET', path: `${org}/disputes`, auth: 'organisation', permission: P.EMPLOYEES_READ,
    handler: async (ctx) => ok((await listDisputes(ctx.db, ctx.organisationId, { status: queryEnum(ctx, 'status', DISPUTE_STATUSES) })).map(toDisputeDto)),
  });

  define({
    method: 'POST', path: `${org}/disputes/:disputeId/resolve`, auth: 'organisation', permission: P.EMPLOYEES_MANAGE,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), RESOLVE_SHAPE);
      if (!input.response.trim()) throw new ValidationError('The request is invalid.', [{ field: 'response', message: 'is required' }]);
      let d;
      try {
        d = await resolveDispute(ctx.db, ctx.organisationId, id(ctx.params.disputeId), input);
      } catch (err) {
        if (err.code === '42501') throw new ConflictError('You cannot answer a dispute you raised yourself; another member must.');
        throw err;
      }
      await audit(ctx, 'dispute.resolved', 'dispute', d.id, { outcome: d.outcome });
      return ok(toDisputeDto(d));
    },
  });
}
