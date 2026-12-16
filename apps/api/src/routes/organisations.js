/**
 * /api/v1/organisations — organisations, members, workplaces, audit log.
 *
 * Tenant-scoped resources are nested under /organisations/:orgId so the
 * tenant is explicit in every URL and verified against membership.
 */
import { NotFoundError, ValidationError } from '#platform/errors.js';
import { created, ok } from '#platform/http/responses.js';
import { pageResult, parsePagination } from '#platform/http/pagination.js';
import { isUuid, validate } from '#platform/validation.js';
import { listAuditEvents, listRowChanges, recordAuditEvent } from '#audit/service.js';
import { isValidAbn, normaliseAbn } from '#organisations/abn.js';
import { PERMISSIONS as P, ROLES } from '#organisations/permissions.js';
import {
  addMember, AUSTRALIAN_STATES, AUSTRALIAN_TIMEZONES, createOrganisation, createWorkplace, getOrganisation,
  getWorkplace, listMembers, listMyOrganisations, listWorkplaces, toMemberDto, toOrganisationDto,
  toWorkplaceDto, updateMember, updateOrganisation, updateWorkplace,
} from '#organisations/service.js';

const ORG_SHAPE = {
  legalName: { type: 'string', required: true, max: 300 },
  tradingName: { type: 'string', nullable: true, max: 300 },
  abn: { type: 'string', nullable: true, max: 20 },
};
const MEMBER_CREATE_SHAPE = {
  email: { type: 'email', required: true },
  role: { type: 'enum', values: ROLES, required: true },
};
const MEMBER_UPDATE_SHAPE = {
  role: { type: 'enum', values: ROLES },
  status: { type: 'enum', values: ['active', 'suspended', 'removed'] },
};
const WORKPLACE_SHAPE = {
  name: { type: 'string', required: true, max: 200 },
  addressLine1: { type: 'string', nullable: true, max: 200 },
  addressLine2: { type: 'string', nullable: true, max: 200 },
  suburb: { type: 'string', nullable: true, max: 100 },
  state: { type: 'enum', values: AUSTRALIAN_STATES, required: true },
  postcode: { type: 'string', nullable: true, pattern: /^\d{4}$/, patternMessage: 'must be 4 digits' },
  timezone: { type: 'enum', values: AUSTRALIAN_TIMEZONES },
  status: { type: 'enum', values: ['active', 'archived'] },
};

/** Validate and normalise an ABN field in place (spaces allowed on input). */
function checkAbn(input) {
  if (input.abn === undefined || input.abn === null) return input;
  if (!isValidAbn(input.abn)) throw new ValidationError('The request is invalid.', [{ field: 'abn', message: 'is not a valid ABN' }]);
  return { ...input, abn: normaliseAbn(input.abn) };
}

function requireUuidParam(value) {
  if (!isUuid(value)) throw new NotFoundError();
  return value;
}

function audit(ctx, action, targetType, targetId, details) {
  return recordAuditEvent(ctx.db, {
    action, organisationId: ctx.organisationId, actorUserId: ctx.user.id,
    targetType, targetId, requestId: ctx.requestId, ip: ctx.ip, details,
  });
}

export function registerOrganisationRoutes(define, { catalog }) {
  // ---- organisations
  define({
    method: 'GET', path: '/api/v1/organisations', auth: 'user',
    handler: async (ctx) => ok((await listMyOrganisations(ctx.db)).map(toOrganisationDto)),
  });

  define({
    method: 'POST', path: '/api/v1/organisations', auth: 'user',
    handler: async (ctx) => {
      const input = checkAbn(validate(await ctx.body(), ORG_SHAPE));
      const org = await createOrganisation(ctx.db, input);
      // The creator is now an owner, so the new organisation can become this transaction's
      // context and the event lands in the organisation's own audit log.
      await ctx.db.query("SELECT set_config('app.organisation_id', $1, true)", [org.id]);
      await recordAuditEvent(ctx.db, { action: 'organisation.created', organisationId: org.id, actorUserId: ctx.user.id, targetType: 'organisation', targetId: org.id, requestId: ctx.requestId, ip: ctx.ip });
      return created(toOrganisationDto({ ...org, role_key: 'owner' }), `/api/v1/organisations/${org.id}`);
    },
  });

  define({
    method: 'GET', path: '/api/v1/organisations/:orgId', auth: 'organisation', permission: P.ORGANISATION_READ,
    // myPermissions lets a portal show only what the member can use; the API still checks every request.
    handler: async (ctx) => ok({
      ...toOrganisationDto({ ...(await getOrganisation(ctx.db, ctx.organisationId)), role_key: ctx.membership.role_key }),
      myPermissions: catalog.permissionsFor(ctx.membership.role_key),
    }),
  });

  define({
    method: 'PATCH', path: '/api/v1/organisations/:orgId', auth: 'organisation', permission: P.ORGANISATION_MANAGE,
    handler: async (ctx) => {
      const input = checkAbn(validate(await ctx.body(), ORG_SHAPE, { partial: true }));
      const org = await updateOrganisation(ctx.db, ctx.organisationId, input);
      await audit(ctx, 'organisation.updated', 'organisation', org.id, { fields: Object.keys(input) });
      return ok(toOrganisationDto(org));
    },
  });

  // ---- members
  define({
    method: 'GET', path: '/api/v1/organisations/:orgId/members', auth: 'organisation', permission: P.MEMBERS_READ,
    handler: async (ctx) => ok((await listMembers(ctx.db, ctx.organisationId)).map(toMemberDto)),
  });

  define({
    method: 'POST', path: '/api/v1/organisations/:orgId/members', auth: 'organisation', permission: P.MEMBERS_MANAGE,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), MEMBER_CREATE_SHAPE);
      const member = await addMember(ctx.db, ctx.organisationId, input, ctx.membership);
      await audit(ctx, 'member.added', 'membership', member.id, { role: member.role_key, userId: member.user_id });
      return created(toMemberDto(member));
    },
  });

  define({
    method: 'PATCH', path: '/api/v1/organisations/:orgId/members/:membershipId', auth: 'organisation', permission: P.MEMBERS_MANAGE,
    handler: async (ctx) => {
      const id = requireUuidParam(ctx.params.membershipId);
      const input = validate(await ctx.body(), MEMBER_UPDATE_SHAPE, { partial: true });
      const member = await updateMember(ctx.db, ctx.organisationId, id, input, ctx.membership);
      await audit(ctx, 'member.updated', 'membership', id, input);
      return ok(toMemberDto(member));
    },
  });

  // ---- workplaces
  define({
    method: 'GET', path: '/api/v1/organisations/:orgId/workplaces', auth: 'organisation', permission: P.WORKPLACES_READ,
    handler: async (ctx) => {
      const status = ctx.query.get('status');
      if (status && !['active', 'archived'].includes(status)) throw new ValidationError('The request is invalid.', [{ field: 'status', message: 'must be active or archived' }]);
      return ok((await listWorkplaces(ctx.db, ctx.organisationId, { status })).map(toWorkplaceDto));
    },
  });

  define({
    method: 'POST', path: '/api/v1/organisations/:orgId/workplaces', auth: 'organisation', permission: P.WORKPLACES_MANAGE,
    handler: async (ctx) => {
      const input = validate(await ctx.body(), WORKPLACE_SHAPE);
      const wp = await createWorkplace(ctx.db, ctx.organisationId, input);
      await audit(ctx, 'workplace.created', 'workplace', wp.id);
      return created(toWorkplaceDto(wp), `/api/v1/organisations/${ctx.organisationId}/workplaces/${wp.id}`);
    },
  });

  define({
    method: 'GET', path: '/api/v1/organisations/:orgId/workplaces/:workplaceId', auth: 'organisation', permission: P.WORKPLACES_READ,
    handler: async (ctx) => {
      const wp = await getWorkplace(ctx.db, ctx.organisationId, requireUuidParam(ctx.params.workplaceId));
      if (!wp) throw new NotFoundError();
      return ok(toWorkplaceDto(wp));
    },
  });

  define({
    method: 'PATCH', path: '/api/v1/organisations/:orgId/workplaces/:workplaceId', auth: 'organisation', permission: P.WORKPLACES_MANAGE,
    handler: async (ctx) => {
      const id = requireUuidParam(ctx.params.workplaceId);
      const input = validate(await ctx.body(), WORKPLACE_SHAPE, { partial: true });
      const wp = await updateWorkplace(ctx.db, ctx.organisationId, id, input);
      await audit(ctx, 'workplace.updated', 'workplace', id, { fields: Object.keys(input) });
      return ok(toWorkplaceDto(wp));
    },
  });

  // ---- audit log
  define({
    method: 'GET', path: '/api/v1/organisations/:orgId/audit-events', auth: 'organisation', permission: P.AUDIT_READ,
    handler: async (ctx) => {
      const { limit, cursor } = parsePagination(ctx.query);
      const rows = await listAuditEvents(ctx.db, ctx.organisationId, { limit, cursor });
      const { items, meta } = pageResult(rows, limit, (r) => ({ i: r.id }));
      return ok(items.map((r) => ({
        id: r.id, occurredAt: r.occurred_at, actorUserId: r.actor_user_id, actorType: r.actor_type, action: r.action,
        targetType: r.target_type, targetId: r.target_id, outcome: r.outcome, requestId: r.request_id, details: r.details,
      })), meta);
    },
  });

  define({
    method: 'GET', path: '/api/v1/organisations/:orgId/history/:resource/:resourceId', auth: 'organisation', permission: P.AUDIT_READ,
    handler: async (ctx) => {
      const tables = { employees: 'workforce.employee_records', employments: 'workforce.employments', workplaces: 'tenancy.workplaces', members: 'tenancy.memberships' };
      const table = tables[ctx.params.resource];
      if (!table) throw new NotFoundError();
      const rows = await listRowChanges(ctx.db, ctx.organisationId, table, requireUuidParam(ctx.params.resourceId));
      return ok(rows.map((r) => ({
        id: r.id, changedAt: r.changed_at, operation: r.operation, changedBy: r.changed_by, requestId: r.request_id,
        changedFields: r.changed_fields, before: r.old_data, after: r.new_data,
      })));
    },
  });
}
