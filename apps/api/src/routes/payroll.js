/**
 * Payroll routes (Milestone 013, ADR-0028), in an organisation's context. Read-only
 * towards every payroll system: data comes in, nothing goes out.
 *
 *   GET   /organisations/:orgId/payroll/providers                          connectors and what each can read
 *   GET   /organisations/:orgId/payroll/connections
 *   POST  /organisations/:orgId/payroll/connections                        { provider, label }
 *   GET   /organisations/:orgId/payroll/connections/:connectionId
 *   PATCH /organisations/:orgId/payroll/connections/:connectionId          { label }
 *   POST  /organisations/:orgId/payroll/connections/:connectionId/disconnect
 *   POST  /organisations/:orgId/payroll/connections/:connectionId/discover capability discovery (a provider: queued with a sync)
 *   POST  /organisations/:orgId/payroll/connections/:connectionId/authorise sign in to the provider: { url } to send the person to (ADR-0037)
 *   POST  /organisations/:orgId/payroll/oauth/complete                     back from the provider: { code, state }
 *   POST  /organisations/:orgId/payroll/connections/:connectionId/sync     queue a provider sync
 *   POST  /organisations/:orgId/payroll/connections/:connectionId/imports  CSV import ({ kind, csv, filename?, mapping?, period?, dryRun? })
 *   GET   /organisations/:orgId/payroll/connections/:connectionId/pay-codes[?status]
 *   GET   /organisations/:orgId/payroll/connections/:connectionId/employees[?status]
 *   POST  /organisations/:orgId/payroll/pay-codes/:payCodeId/mapping       { category | null }
 *   POST  /organisations/:orgId/payroll/employee-matches/:matchId          { employmentId | null }
 *   GET   /organisations/:orgId/payroll/sync-runs[?connectionId]           sync history
 *   GET   /organisations/:orgId/payroll/sync-runs/:syncRunId
 *   GET   /organisations/:orgId/payroll/sync-runs/:syncRunId/payloads/:ordinal   the exact bytes received (audited)
 *   GET   /organisations/:orgId/payroll/pay-runs[?connectionId]
 *   GET   /organisations/:orgId/payroll/pay-runs/:payRunId                 per employee: match, pay by category, shifts, blockers
 *   POST  /organisations/:orgId/payroll/pay-runs/:payRunId/assessments     assess matched employments ({ employmentIds?, publicHolidays? })
 */
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '#platform/errors.js';
import { accepted, attachment, created, ok } from '#platform/http/responses.js';
import { isUuid, isValidDate, validate } from '#platform/validation.js';
import { recordAuditEvent } from '#audit/service.js';
import { PERMISSIONS as P } from '#organisations/permissions.js';
import * as compliance from '#compliance/service.js';
import * as payroll from '#payroll/service.js';
import * as providers from '#payroll/provider-sync.js';
import { dataKeys } from '#platform/encryption.js';
import { FIELDS, IMPORT_KINDS } from '#payroll/csv-import.js';

const id = (v) => {
  if (!isUuid(v)) throw new NotFoundError();
  return v;
};
const invalid = (field, message) => new ValidationError('The request is invalid.', [{ field, message }]);

function mappingOf(kind, raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid('mapping', 'must be an object of field → column name');
  for (const [field, header] of Object.entries(raw)) {
    if (!Object.hasOwn(FIELDS[kind], field)) throw invalid(`mapping.${field}`, `is not a ${kind} field. Fields: ${Object.keys(FIELDS[kind]).join(', ')}`);
    if (typeof header !== 'string' || !header.trim() || header.length > 200) throw invalid(`mapping.${field}`, 'must name a column');
  }
  return raw;
}

function periodOf(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid('period', 'must be { start, end, paymentDate? }');
  return validate(raw, { start: { type: 'string', required: true, max: 20 }, end: { type: 'string', required: true, max: 20 }, paymentDate: { type: 'string', nullable: true, max: 20 } });
}

export function registerPayrollRoutes(define, { catalog, config, payrollFetch = fetch }) {
  const keys = dataKeys(config);
  const org = '/api/v1/organisations/:orgId';
  const base = `${org}/payroll`;
  const can = (ctx, permission) => catalog.has(ctx.membership.role_key, permission);
  const audit = (ctx, action, targetType, targetId, details) => recordAuditEvent(ctx.db, {
    action, organisationId: ctx.organisationId, actorUserId: ctx.user.id, targetType, targetId, requestId: ctx.requestId, ip: ctx.ip, details,
  });

  define({
    method: 'GET', path: `${base}/providers`, auth: 'organisation', permission: P.PAYROLL_READ,
    handler: async () => ok({ providers: payroll.catalogue(config), importKinds: Object.fromEntries(IMPORT_KINDS.map((k) => [k, Object.entries(FIELDS[k]).map(([field, s]) => ({ field, label: s.label, required: Boolean(s.required) }))])), mappingCategories: payroll.MAPPING_CATEGORIES }),
  });

  define({
    method: 'GET', path: `${base}/connections`, auth: 'organisation', permission: P.PAYROLL_READ,
    handler: async (ctx) => ok(await payroll.listConnections(ctx.db, ctx.organisationId)),
  });

  define({
    method: 'POST', path: `${base}/connections`, auth: 'organisation', permission: P.PAYROLL_MANAGE,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), { provider: { type: 'string', required: true, max: 40 }, label: { type: 'string', required: true, max: 100 } });
      const conn = await payroll.createConnection(ctx.db, ctx.organisationId, input, { config });
      await audit(ctx, 'payroll.connection.created', 'payroll_connection', conn.id, { provider: conn.provider });
      return created(conn, `/api/v1/organisations/${ctx.organisationId}/payroll/connections/${conn.id}`);
    },
  });

  define({
    method: 'GET', path: `${base}/connections/:connectionId`, auth: 'organisation', permission: P.PAYROLL_READ,
    handler: async (ctx) => ok(await payroll.getConnection(ctx.db, ctx.organisationId, id(ctx.params.connectionId))),
  });

  define({
    method: 'PATCH', path: `${base}/connections/:connectionId`, auth: 'organisation', permission: P.PAYROLL_MANAGE,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), { label: { type: 'string', required: true, max: 100 } });
      const conn = await payroll.renameConnection(ctx.db, ctx.organisationId, id(ctx.params.connectionId), input);
      await audit(ctx, 'payroll.connection.renamed', 'payroll_connection', conn.id, { label: conn.label });
      return ok(conn);
    },
  });

  define({
    method: 'POST', path: `${base}/connections/:connectionId/disconnect`, auth: 'organisation', permission: P.PAYROLL_MANAGE,
    handler: async (ctx) => {
      const conn = await payroll.disconnect(ctx.db, ctx.organisationId, id(ctx.params.connectionId));
      await audit(ctx, 'payroll.connection.disconnected', 'payroll_connection', conn.id, {});
      return ok(conn);
    },
  });

  define({
    method: 'POST', path: `${base}/connections/:connectionId/discover`, auth: 'organisation', permission: P.PAYROLL_MANAGE,
    handler: async (ctx) => {
      const connectionId = id(ctx.params.connectionId);
      // A provider is asked over its API, in the worker, with a sync.
      if ((await payroll.getConnection(ctx.db, ctx.organisationId, connectionId)).provider !== 'csv') {
        return accepted(await providers.requestSync(ctx.db, ctx.organisationId, connectionId, { config, userId: ctx.user.id }));
      }
      const r = await payroll.discover(ctx.db, ctx.organisationId, connectionId);
      return ok({ ...r, connection: await payroll.getConnection(ctx.db, ctx.organisationId, ctx.params.connectionId) });
    },
  });

  // Provider connections (ADR-0037): signing in to the provider, and syncing.
  define({
    method: 'POST', path: `${base}/connections/:connectionId/authorise`, auth: 'organisation', permission: P.PAYROLL_MANAGE,
    handler: async (ctx) => {
      validate((await ctx.body()) ?? {}, {});
      const connectionId = id(ctx.params.connectionId);
      const r = await providers.startAuthorisation(ctx.db, ctx.organisationId, connectionId, { config, keys, userId: ctx.user.id });
      await audit(ctx, 'payroll.connection.sign_in_started', 'payroll_connection', connectionId, {});
      return ok(r);
    },
  });

  define({
    method: 'POST', path: `${base}/oauth/complete`, auth: 'organisation', permission: P.PAYROLL_MANAGE,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), { code: { type: 'string', required: true, max: 2000, trim: false }, state: { type: 'string', required: true, max: 200 } });
      const r = await providers.completeAuthorisation(ctx.db, ctx.organisationId, input, { config, keys, userId: ctx.user.id, fetchImpl: payrollFetch });
      await audit(ctx, 'payroll.connection.signed_in', 'payroll_connection', r.connectionId, { providerAccount: r.tenant?.name ?? null });
      return ok({ connection: await payroll.getConnection(ctx.db, ctx.organisationId, r.connectionId), syncQueued: true });
    },
  });

  define({
    method: 'POST', path: `${base}/connections/:connectionId/sync`, auth: 'organisation', permission: P.PAYROLL_MANAGE,
    handler: async (ctx) => {
      validate((await ctx.body()) ?? {}, {});
      const connectionId = id(ctx.params.connectionId);
      const r = await providers.requestSync(ctx.db, ctx.organisationId, connectionId, { config, userId: ctx.user.id });
      await audit(ctx, 'payroll.sync_requested', 'payroll_connection', connectionId, {});
      return accepted(r);
    },
  });

  define({
    method: 'POST', path: `${base}/connections/:connectionId/imports`, auth: 'organisation', permission: P.PAYROLL_MANAGE,
    handler: async (ctx) => {
      const body = (await ctx.body()) ?? {};
      const { mapping, period, ...rest } = body;
      const input = validate(rest, {
        kind: { type: 'enum', values: IMPORT_KINDS, required: true },
        csv: { type: 'string', required: true, max: 900_000, trim: false },
        filename: { type: 'string', nullable: true, max: 200 },
        dryRun: { type: 'boolean' },
      });
      const r = await payroll.importCsv(ctx.db, ctx.organisationId, id(ctx.params.connectionId), {
        ...input, mapping: mappingOf(input.kind, mapping), period: periodOf(period),
      }, { keys });
      if (input.dryRun) return ok(r);
      await audit(ctx, 'payroll.imported', 'payroll_sync_run', r.syncRun.id, { kind: input.kind, rows: r.rows, sha256: r.rawPayload.sha256 });
      return created(r);
    },
  });

  define({
    method: 'GET', path: `${base}/connections/:connectionId/pay-codes`, auth: 'organisation', permission: P.PAYROLL_READ,
    handler: async (ctx) => {
      const status = ctx.query.get('status');
      if (status && !['unmapped', 'mapped', 'excluded'].includes(status)) throw invalid('status', 'must be unmapped, mapped or excluded');
      const connectionId = id(ctx.params.connectionId);
      await payroll.getConnection(ctx.db, ctx.organisationId, connectionId);
      return ok(await payroll.listPayCodes(ctx.db, ctx.organisationId, connectionId, { status }));
    },
  });

  define({
    method: 'GET', path: `${base}/connections/:connectionId/employees`, auth: 'organisation', permission: P.PAYROLL_READ,
    handler: async (ctx) => {
      const status = ctx.query.get('status');
      if (status && !['unmatched', 'matched'].includes(status)) throw invalid('status', 'must be unmatched or matched');
      const connectionId = id(ctx.params.connectionId);
      await payroll.getConnection(ctx.db, ctx.organisationId, connectionId);
      return ok(await payroll.listEmployeeMatches(ctx.db, ctx.organisationId, connectionId, { status }));
    },
  });

  define({
    method: 'POST', path: `${base}/pay-codes/:payCodeId/mapping`, auth: 'organisation', permission: P.PAYROLL_MANAGE,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), { category: { type: 'string', nullable: true, max: 40 } });
      if (input.category === undefined) throw invalid('category', 'is required (null unmaps the code)');
      if (input.category !== null && !payroll.MAPPING_CATEGORIES.includes(input.category)) throw invalid('category', `must be one of: ${payroll.MAPPING_CATEGORIES.join(', ')}, or null`);
      const p = await payroll.mapPayCode(ctx.db, ctx.organisationId, id(ctx.params.payCodeId), input.category);
      await audit(ctx, 'payroll.pay_code.mapped', 'payroll_pay_code', p.id, { code: p.code, category: p.category });
      return ok(p);
    },
  });

  define({
    method: 'POST', path: `${base}/employee-matches/:matchId`, auth: 'organisation', permission: P.PAYROLL_MANAGE,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), { employmentId: { type: 'uuid', nullable: true } });
      if (input.employmentId === undefined) throw invalid('employmentId', 'is required (null clears the match)');
      const m = await payroll.matchEmployee(ctx.db, ctx.organisationId, id(ctx.params.matchId), input.employmentId);
      await audit(ctx, 'payroll.employee.matched', 'payroll_employee_match', m.id, { externalId: m.externalId, employmentId: m.employmentId });
      return ok(m);
    },
  });

  define({
    method: 'GET', path: `${base}/sync-runs`, auth: 'organisation', permission: P.PAYROLL_READ,
    handler: async (ctx) => {
      const connectionId = ctx.query.get('connectionId');
      if (connectionId && !isUuid(connectionId)) throw invalid('connectionId', 'must be a UUID');
      return ok(await payroll.listSyncRuns(ctx.db, ctx.organisationId, { connectionId }));
    },
  });

  define({
    method: 'GET', path: `${base}/sync-runs/:syncRunId`, auth: 'organisation', permission: P.PAYROLL_READ,
    handler: async (ctx) => ok(await payroll.getSyncRun(ctx.db, ctx.organisationId, id(ctx.params.syncRunId))),
  });

  define({
    method: 'GET', path: `${base}/sync-runs/:syncRunId/payloads/:ordinal`, auth: 'organisation', permission: P.PAYROLL_READ,
    handler: async (ctx) => {
      const ordinal = Number(ctx.params.ordinal);
      if (!/^\d{1,6}$/.test(ctx.params.ordinal)) throw new NotFoundError();
      const p = await payroll.getRawPayload(ctx.db, ctx.organisationId, id(ctx.params.syncRunId), ordinal, { keys });
      await audit(ctx, 'report.exported', 'payroll_sync_run', ctx.params.syncRunId, { report: 'payroll_raw_payload', ordinal, sha256: p.sha256 });
      return attachment(p.body, p.mediaType, p.source.split(/[\\/]/).pop() || 'payload');
    },
  });

  define({
    method: 'GET', path: `${base}/pay-runs`, auth: 'organisation', permission: P.PAYROLL_READ,
    handler: async (ctx) => {
      const connectionId = ctx.query.get('connectionId');
      if (connectionId && !isUuid(connectionId)) throw invalid('connectionId', 'must be a UUID');
      return ok(await payroll.listPayRuns(ctx.db, ctx.organisationId, { connectionId }));
    },
  });

  define({
    method: 'GET', path: `${base}/pay-runs/:payRunId`, auth: 'organisation', permission: P.PAYROLL_READ,
    handler: async (ctx) => ok(await payroll.getPayRun(ctx.db, ctx.organisationId, id(ctx.params.payRunId), { canReadCompliance: can(ctx, P.COMPLIANCE_READ) })),
  });

  define({
    method: 'POST', path: `${base}/pay-runs/:payRunId/assessments`, auth: 'organisation', permission: P.COMPLIANCE_MANAGE,
    handler: async (ctx) => {
      if (!can(ctx, P.PAYROLL_READ)) throw new ForbiddenError('Assessing a pay run needs access to payroll data.');
      const body = (await ctx.body()) ?? {};
      const { employmentIds, publicHolidays, ...rest } = body;
      validate(rest, {});
      if (employmentIds !== undefined && (!Array.isArray(employmentIds) || employmentIds.length > 500 || !employmentIds.every(isUuid))) throw invalid('employmentIds', 'must be a list of employment identifiers');
      if (publicHolidays !== undefined && (!Array.isArray(publicHolidays) || publicHolidays.length > 50 || !publicHolidays.every(isValidDate))) throw invalid('publicHolidays', 'must be a list of dates (YYYY-MM-DD)');
      const payRunId = id(ctx.params.payRunId);
      const run = await payroll.getPayRun(ctx.db, ctx.organisationId, payRunId);
      const matched = [...new Set(run.employees.map((e) => e.match?.employmentId).filter(Boolean))];
      const targets = employmentIds ? [...new Set(employmentIds.map((x) => x.toLowerCase()))] : matched;
      if (targets.length === 0) throw new ConflictError('No employee in this pay run is matched to an employment yet.');

      // Each employment is assessed on its own: one that cannot be assessed does not stop the others.
      const results = [];
      for (const employmentId of targets) {
        await ctx.db.query('SAVEPOINT pay_run_assessment');
        try {
          const input = await payroll.assessmentInput(ctx.db, ctx.organisationId, payRunId, employmentId);
          const a = await compliance.createAssessment(ctx.db, ctx.organisationId, { employmentId, ...input, publicHolidays: publicHolidays ?? [] });
          await audit(ctx, 'compliance.assessment.created', 'compliance_assessment', a.id, { employmentId, overall: a.overall_category, inputSha256: a.input_sha256, payRunId });
          await ctx.db.query('RELEASE SAVEPOINT pay_run_assessment');
          results.push({ employmentId, assessmentId: a.id, overall: a.overall_category, expectedTotal: a.expected_total, paidTotal: a.paid_total, difference: a.difference });
        } catch (err) {
          await ctx.db.query('ROLLBACK TO SAVEPOINT pay_run_assessment');
          if (!(err instanceof ValidationError || err instanceof ConflictError || err instanceof NotFoundError)) throw err;
          results.push({ employmentId, assessmentId: null, problem: { code: err.code, message: err.message, details: err.details ?? null } });
        }
      }
      return created({ payRunId, assessed: results.filter((r) => r.assessmentId).length, notAssessed: results.filter((r) => !r.assessmentId).length, results });
    },
  });
}
