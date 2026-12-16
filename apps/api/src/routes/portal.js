/**
 * Employer portal read models, bulk import and reports (Milestone 011, ADR-0026).
 *
 *   GET  /organisations/:orgId/dashboard                        counts per area the member's role can see
 *   GET  /organisations/:orgId/employments[?status&q&asAt]      employments with employee, classification, latest assessment
 *                                                               (status=none: employees with no employment)
 *   POST /organisations/:orgId/employees/import                 CSV import, all or nothing ({ csv, dryRun })
 *   GET  /organisations/:orgId/reports/{workforce,assessments,remediations}.csv
 *
 * Reports are CSV attachments (formula-safe, see #platform/csv.js); every
 * export is audited because it takes personal information out of AwardWise.
 */
import { ValidationError } from '#platform/errors.js';
import { attachment, created, ok } from '#platform/http/responses.js';
import { isValidDate, validate } from '#platform/validation.js';
import { toCsv } from '#platform/csv.js';
import { recordAuditEvent } from '#audit/service.js';
import { PERMISSIONS as P } from '#organisations/permissions.js';
import { createEmployee, createEmployment } from '#workforce/service.js';
import { dashboard, employmentsOverview } from '#workforce/overview.js';
import { IMPORT_COLUMNS, IMPORT_MAX_ROWS, planImport } from '#workforce/import.js';

const today = () => new Date().toISOString().slice(0, 10);
const CSV_TYPE = 'text/csv; charset=utf-8';

function asAtOf(ctx) {
  const asAt = ctx.query.get('asAt') ?? today();
  if (!isValidDate(asAt)) throw new ValidationError('The request is invalid.', [{ field: 'asAt', message: 'must be a date (YYYY-MM-DD)' }]);
  return asAt;
}

export function registerPortalRoutes(define, { catalog }) {
  const org = '/api/v1/organisations/:orgId';
  const can = (ctx) => (permission) => catalog.has(ctx.membership.role_key, permission);
  const audit = (ctx, action, details) => recordAuditEvent(ctx.db, {
    action, organisationId: ctx.organisationId, actorUserId: ctx.user.id, targetType: 'organisation', targetId: ctx.organisationId,
    requestId: ctx.requestId, ip: ctx.ip, details,
  });

  define({
    method: 'GET', path: `${org}/dashboard`, auth: 'organisation', permission: P.ORGANISATION_READ,
    handler: async (ctx) => ok(await dashboard(ctx.db, ctx.organisationId, can(ctx), asAtOf(ctx))),
  });

  define({
    method: 'GET', path: `${org}/employments`, auth: 'organisation', permission: P.EMPLOYEES_READ,
    handler: async (ctx) => {
      const status = ctx.query.get('status') ?? 'current';
      if (!['current', 'ended', 'future', 'all', 'none'].includes(status)) throw new ValidationError('The request is invalid.', [{ field: 'status', message: 'must be current, ended, future, all or none' }]);
      const q = ctx.query.get('q')?.trim().slice(0, 100) || null;
      return ok(await employmentsOverview(ctx.db, ctx.organisationId, can(ctx), { asAt: asAtOf(ctx), status, q }));
    },
  });

  define({
    method: 'POST', path: `${org}/employees/import`, auth: 'organisation', permission: P.EMPLOYEES_MANAGE,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), { csv: { type: 'string', required: true, max: 900_000 }, dryRun: { type: 'boolean' } });
      const existingNumbers = new Set((await ctx.db.query(
        'SELECT employee_number FROM workforce.employee_records WHERE organisation_id = $1 AND employee_number IS NOT NULL', [ctx.organisationId])).rows.map((r) => r.employee_number));
      const workplaces = new Map((await ctx.db.query(
        "SELECT id, name FROM tenancy.workplaces WHERE organisation_id = $1 AND status = 'active'", [ctx.organisationId])).rows.map((w) => [w.name.toLowerCase(), w.id]));
      const { rows, problems } = planImport(input.csv, { existingNumbers, workplaces });
      const summary = { employees: rows.length, employments: rows.filter((r) => r.employment).length, columns: IMPORT_COLUMNS, maxRows: IMPORT_MAX_ROWS };
      if (input.dryRun) {
        return ok({ ...summary, valid: problems.length === 0, problems, preview: rows.slice(0, 20).map(({ line, employee, employment }) => ({ line, employee, employment })) });
      }
      if (problems.length) {
        throw new ValidationError('The file has problems; nothing was imported.', problems.map((p) => ({ field: p.field ? `line ${p.line}: ${p.field}` : `line ${p.line}`, message: p.message })));
      }
      const ids = [];
      for (const { employee, employment } of rows) {
        const emp = await createEmployee(ctx.db, ctx.organisationId, employee);
        ids.push(emp.id);
        if (employment) await createEmployment(ctx.db, ctx.organisationId, emp.id, employment);
      }
      await audit(ctx, 'employees.imported', { employees: summary.employees, employments: summary.employments });
      return created({ ...summary, valid: true, problems: [], employeeIds: ids });
    },
  });

  // ---------------------------------------------------------------- reports

  define({
    method: 'GET', path: `${org}/reports/workforce.csv`, auth: 'organisation', permission: P.EMPLOYEES_READ,
    handler: async (ctx) => {
      const asAt = asAtOf(ctx);
      const rows = await employmentsOverview(ctx.db, ctx.organisationId, can(ctx), { asAt, status: 'all' });
      const withClass = can(ctx)(P.CLASSIFICATION_READ);
      const withCompliance = can(ctx)(P.COMPLIANCE_READ);
      const header = ['employee_number', 'given_name', 'family_name', 'employee_status', 'position_title', 'employment_type', 'engagement', 'start_date', 'end_date', 'workplace',
        ...(withClass ? ['award', 'classification', 'classified_from', 'open_classification_requests'] : []),
        ...(withCompliance ? ['latest_assessment', 'assessed_period_start', 'assessed_period_end'] : [])];
      const csv = toCsv(header, rows.map((r) => [
        r.employee.employeeNumber, r.employee.givenName, r.employee.familyName, r.employee.status, r.positionTitle, r.employmentType, r.engagement, r.startDate, r.endDate, r.workplaceName,
        ...(withClass ? [r.classification?.instrumentCode, r.classification?.classificationKey, r.classification?.effectiveFrom, r.openClassificationRequests] : []),
        ...(withCompliance ? [r.latestAssessment?.overall, r.latestAssessment?.periodStart, r.latestAssessment?.periodEnd] : []),
      ]));
      await audit(ctx, 'report.exported', { report: 'workforce', rows: rows.length, asAt });
      return attachment(csv, CSV_TYPE, `workforce-${asAt}.csv`);
    },
  });

  define({
    method: 'GET', path: `${org}/reports/assessments.csv`, auth: 'organisation', permission: P.COMPLIANCE_READ,
    handler: async (ctx) => {
      const status = ctx.query.get('status') ?? 'current';
      if (!['current', 'all'].includes(status)) throw new ValidationError('The request is invalid.', [{ field: 'status', message: 'must be current or all' }]);
      const rows = (await ctx.db.query(
        `SELECT a.id, a.period_start, a.period_end, a.status, a.trigger, a.overall_category, a.expected_total, a.paid_total, a.difference, a.created_at,
                v.review_status AS kb_review_status, rs.review_status AS rule_set_review_status, i.code AS instrument_code,
                r.employee_number, r.given_name, r.family_name, e.position_title,
                (SELECT string_agg(m.status, ';' ORDER BY f.ordinal) FROM compliance.findings f JOIN compliance.remediations m ON m.organisation_id = f.organisation_id AND m.finding_id = f.id
                  WHERE f.organisation_id = a.organisation_id AND f.assessment_id = a.id) AS remediation
           FROM compliance.assessments a
           JOIN workforce.employments e ON e.organisation_id = a.organisation_id AND e.id = a.employment_id
           JOIN workforce.employee_records r ON r.organisation_id = e.organisation_id AND r.id = e.employee_record_id
           LEFT JOIN kb.instrument_versions v ON v.id = a.kb_version_id
           LEFT JOIN kb.instruments i ON i.id = v.instrument_id
           LEFT JOIN kb.rule_sets rs ON rs.id = a.rule_set_id
          WHERE a.organisation_id = $1 ${status === 'current' ? "AND a.status = 'current'" : ''}
          ORDER BY a.period_start DESC, r.family_name, r.given_name, a.created_at DESC
          LIMIT 10000`, [ctx.organisationId])).rows;
      const d = (x) => (x ? new Date(x).toISOString().slice(0, 10) : null);
      const csv = toCsv(
        ['assessment_id', 'employee_number', 'given_name', 'family_name', 'position_title', 'period_start', 'period_end', 'status', 'trigger', 'overall', 'expected_total', 'paid_total', 'difference',
          'award', 'award_data_review', 'rules_review', 'remediation', 'assessed_at'],
        rows.map((r) => [r.id, r.employee_number, r.given_name, r.family_name, r.position_title, d(r.period_start), d(r.period_end), r.status, r.trigger, r.overall_category,
          r.expected_total, r.paid_total, r.difference, r.instrument_code, r.kb_review_status, r.rule_set_review_status, r.remediation, new Date(r.created_at).toISOString()]));
      await audit(ctx, 'report.exported', { report: 'assessments', rows: rows.length, status });
      return attachment(csv, CSV_TYPE, `assessments-${today()}.csv`);
    },
  });

  define({
    method: 'GET', path: `${org}/reports/remediations.csv`, auth: 'organisation', permission: P.COMPLIANCE_READ,
    handler: async (ctx) => {
      const rows = (await ctx.db.query(
        `SELECT m.id, m.status, m.amount, m.note, m.resolution_note, m.created_at, m.closed_at,
                f.category, f.title, a.id AS assessment_id, a.period_start, a.period_end,
                r.employee_number, r.given_name, r.family_name
           FROM compliance.remediations m
           JOIN compliance.findings f ON f.organisation_id = m.organisation_id AND f.id = m.finding_id
           JOIN compliance.assessments a ON a.organisation_id = f.organisation_id AND a.id = f.assessment_id
           JOIN workforce.employments e ON e.organisation_id = a.organisation_id AND e.id = a.employment_id
           JOIN workforce.employee_records r ON r.organisation_id = e.organisation_id AND r.id = e.employee_record_id
          WHERE m.organisation_id = $1
          ORDER BY m.created_at DESC LIMIT 10000`, [ctx.organisationId])).rows;
      const d = (x) => (x ? new Date(x).toISOString().slice(0, 10) : null);
      const csv = toCsv(
        ['remediation_id', 'status', 'amount', 'employee_number', 'given_name', 'family_name', 'finding_category', 'finding', 'assessment_id', 'period_start', 'period_end', 'note', 'resolution_note', 'opened_at', 'closed_at'],
        rows.map((r) => [r.id, r.status, r.amount, r.employee_number, r.given_name, r.family_name, r.category, r.title, r.assessment_id, d(r.period_start), d(r.period_end),
          r.note, r.resolution_note, new Date(r.created_at).toISOString(), r.closed_at ? new Date(r.closed_at).toISOString() : null]));
      await audit(ctx, 'report.exported', { report: 'remediations', rows: rows.length });
      return attachment(csv, CSV_TYPE, `remediations-${today()}.csv`);
    },
  });
}
