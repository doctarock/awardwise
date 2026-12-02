/**
 * /api/v1/organisations/:orgId/employees — employee records and employments.
 * Viewing an employee record is itself audited (access history).
 */
import { NotFoundError, ValidationError } from '#platform/errors.js';
import { created, ok } from '#platform/http/responses.js';
import { pageResult, parsePagination } from '#platform/http/pagination.js';
import { isUuid, validate } from '#platform/validation.js';
import { recordAuditEvent } from '#audit/service.js';
import { PERMISSIONS as P } from '#organisations/permissions.js';
import {
  createEmployee, createEmployment, employeeCursor, EMPLOYMENT_TYPES, ENGAGEMENTS, getEmployee, listEmployees,
  listEmployments, toEmployeeDto, toEmploymentDto, updateEmployee, updateEmployment,
} from '#workforce/service.js';

const EMPLOYEE_SHAPE = {
  employeeNumber: { type: 'string', nullable: true, max: 50 },
  givenName: { type: 'string', required: true, max: 100 },
  familyName: { type: 'string', required: true, max: 100 },
  preferredName: { type: 'string', nullable: true, max: 100 },
  contactEmail: { type: 'email', nullable: true },
  status: { type: 'enum', values: ['active', 'inactive'] },
};
const EMPLOYMENT_SHAPE = {
  workplaceId: { type: 'uuid', nullable: true },
  positionTitle: { type: 'string', nullable: true, max: 200 },
  employmentType: { type: 'enum', values: EMPLOYMENT_TYPES, required: true },
  engagement: { type: 'enum', values: ENGAGEMENTS },
  startDate: { type: 'date', required: true },
  endDate: { type: 'date', nullable: true },
};

function id(value) {
  if (!isUuid(value)) throw new NotFoundError();
  return value;
}

function checkDates(startDate, endDate) {
  if (startDate && endDate && endDate < startDate) {
    throw new ValidationError('The request is invalid.', [{ field: 'endDate', message: 'must not be before startDate' }]);
  }
}

function audit(ctx, action, targetType, targetId, details) {
  return recordAuditEvent(ctx.db, {
    action, organisationId: ctx.organisationId, actorUserId: ctx.user.id,
    targetType, targetId, requestId: ctx.requestId, ip: ctx.ip, details,
  });
}

async function requireEmployee(ctx, employeeId) {
  const emp = await getEmployee(ctx.db, ctx.organisationId, employeeId);
  if (!emp) throw new NotFoundError();
  return emp;
}

export function registerWorkforceRoutes(define) {
  const base = '/api/v1/organisations/:orgId/employees';

  define({
    method: 'GET', path: base, auth: 'organisation', permission: P.EMPLOYEES_READ,
    handler: async (ctx) => {
      const { limit, cursor } = parsePagination(ctx.query);
      const status = ctx.query.get('status');
      if (status && !['active', 'inactive'].includes(status)) throw new ValidationError('The request is invalid.', [{ field: 'status', message: 'must be active or inactive' }]);
      const q = ctx.query.get('q')?.trim().slice(0, 100) || null;
      const rows = await listEmployees(ctx.db, ctx.organisationId, { limit, cursor, status, q });
      const { items, meta } = pageResult(rows, limit, employeeCursor);
      return ok(items.map(toEmployeeDto), meta);
    },
  });

  define({
    method: 'POST', path: base, auth: 'organisation', permission: P.EMPLOYEES_MANAGE,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), EMPLOYEE_SHAPE);
      const emp = await createEmployee(ctx.db, ctx.organisationId, input);
      await audit(ctx, 'employee.created', 'employee', emp.id);
      return created(toEmployeeDto(emp), `/api/v1/organisations/${ctx.organisationId}/employees/${emp.id}`);
    },
  });

  define({
    method: 'GET', path: `${base}/:employeeId`, auth: 'organisation', permission: P.EMPLOYEES_READ,
    handler: async (ctx) => {
      const emp = await requireEmployee(ctx, id(ctx.params.employeeId));
      const employments = await listEmployments(ctx.db, ctx.organisationId, emp.id);
      await audit(ctx, 'employee.viewed', 'employee', emp.id);
      return ok({ ...toEmployeeDto(emp), employments: employments.map(toEmploymentDto) });
    },
  });

  define({
    method: 'PATCH', path: `${base}/:employeeId`, auth: 'organisation', permission: P.EMPLOYEES_MANAGE,
    handler: async (ctx) => {
      const employeeId = id(ctx.params.employeeId);
      const input = validate(await ctx.body(), EMPLOYEE_SHAPE, { partial: true });
      const emp = await updateEmployee(ctx.db, ctx.organisationId, employeeId, input);
      await audit(ctx, 'employee.updated', 'employee', employeeId, { fields: Object.keys(input) });
      return ok(toEmployeeDto(emp));
    },
  });

  define({
    method: 'GET', path: `${base}/:employeeId/employments`, auth: 'organisation', permission: P.EMPLOYEES_READ,
    handler: async (ctx) => {
      const emp = await requireEmployee(ctx, id(ctx.params.employeeId));
      return ok((await listEmployments(ctx.db, ctx.organisationId, emp.id)).map(toEmploymentDto));
    },
  });

  define({
    method: 'POST', path: `${base}/:employeeId/employments`, auth: 'organisation', permission: P.EMPLOYEES_MANAGE,
    handler: async (ctx) => {
      const emp = await requireEmployee(ctx, id(ctx.params.employeeId));
      const input = validate(await ctx.body(), EMPLOYMENT_SHAPE);
      checkDates(input.startDate, input.endDate);
      const employment = await createEmployment(ctx.db, ctx.organisationId, emp.id, input);
      await audit(ctx, 'employment.created', 'employment', employment.id, { employeeId: emp.id });
      return created(toEmploymentDto(employment));
    },
  });

  define({
    method: 'PATCH', path: `${base}/:employeeId/employments/:employmentId`, auth: 'organisation', permission: P.EMPLOYEES_MANAGE,
    handler: async (ctx) => {
      const employeeId = id(ctx.params.employeeId);
      const employmentId = id(ctx.params.employmentId);
      const input = validate(await ctx.body(), EMPLOYMENT_SHAPE, { partial: true });
      checkDates(input.startDate, input.endDate);
      const employment = await updateEmployment(ctx.db, ctx.organisationId, employeeId, employmentId, input);
      await audit(ctx, 'employment.updated', 'employment', employmentId, { fields: Object.keys(input) });
      return ok(toEmploymentDto(employment));
    },
  });
}
