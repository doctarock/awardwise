/**
 * Milestone 007 (ADR-0014).
 *
 *   /api/v1/organisations/:orgId/...  the employer: invitations, claims, change requests, shared evidence
 *   /api/v1/me/...                    the person: accepting invitations, their links and records,
 *                                     qualifications, evidence and shares, change requests
 *
 * The person's routes run with a user context only. What they can see of an
 * employer is decided by RLS (0009), not here.
 */
import { NotFoundError, RateLimitedError, ValidationError } from '#platform/errors.js';
import { created, ok } from '#platform/http/responses.js';
import { dataKeys } from '#platform/encryption.js';
import { isUuid, validate } from '#platform/validation.js';
import { recordAuditEvent } from '#audit/service.js';
import { hitThrottle } from '#identity/service.js';
import { throttleKey } from '#identity/tokens.js';
import { PERMISSIONS as P } from '#organisations/permissions.js';
import { parseMediaType } from '#knowledgebase/documents.js';
import { toEmployeeDto, toEmploymentDto, updateEmployee } from '#workforce/service.js';
import {
  acceptInvitation, CHANGE_FIELDS, createChangeRequest, createInvitation, decideLink, getMyRecord, leaveLink,
  listChangeRequests, listInvitations, listLinks, listMyChangeRequests, listMyLinks, resolveChangeRequest, revokeInvitation,
  toChangeRequestDto, toInvitationDto, toLinkDto, withdrawChangeRequest,
} from '#workforce/links.js';
import {
  archiveEvidence, archiveQualification, createEvidence, createQualification, EVIDENCE_TYPES, getMyEvidence, getSharedEvidence,
  listEvidence, listMyShares, listQualifications, listSharedEvidence, readEvidence, revokeShare, shareEvidence, toEvidenceDto, toQualificationDto,
  toShareDto, toSharedEvidenceDto, updateQualification,
} from '#personal/service.js';

const id = (value) => {
  if (!isUuid(value)) throw new NotFoundError();
  return value;
};
const NOTE = { type: 'string', max: 2000 };
const INVITE_SHAPE = { email: { type: 'email', nullable: true } };
const DECISION_SHAPE = { note: { ...NOTE, nullable: true } };
const REQUIRED_NOTE_SHAPE = { note: { ...NOTE, required: true } };
const ACCEPT_SHAPE = { token: { type: 'string', required: true, max: 100 } };
const CHANGE_SHAPE = {
  field: { type: 'enum', values: CHANGE_FIELDS, required: true },
  proposedValue: { type: 'string', nullable: true, max: 300 },
  reason: { type: 'string', required: true, max: 2000 },
};
const QUALIFICATION_SHAPE = {
  title: { type: 'string', required: true, max: 200 },
  issuer: { type: 'string', nullable: true, max: 200 },
  qualificationCode: { type: 'string', nullable: true, max: 50 },
  aqfLevel: { type: 'integer', nullable: true, min: 1, max: 10 },
  awardedOn: { type: 'date', nullable: true },
  expiresOn: { type: 'date', nullable: true },
  notes: { type: 'string', nullable: true, max: 2000 },
};
const SHARE_SHAPE = { linkId: { type: 'uuid', required: true } };
const STATUS = (values) => (ctx) => {
  const s = ctx.query.get('status');
  if (s && !values.includes(s)) throw new ValidationError('The request is invalid.', [{ field: 'status', message: `must be one of: ${values.join(', ')}` }]);
  return s || null;
};
const linkStatus = STATUS(['claimed', 'verified', 'rejected', 'withdrawn', 'ended']);
const requestStatus = STATUS(['open', 'accepted', 'declined', 'withdrawn']);

/** Send an evidence file, decrypted and checked, with the same protections as source documents. */
async function sendEvidence(ctx, storage, keys, row) {
  const { media_type: mediaType, sha256, filename } = row;
  const body = await readEvidence(storage, row, keys);
  const spec = EVIDENCE_TYPES[mediaType];
  const res = ctx.res;
  res.statusCode = 200;
  res.setHeader('content-type', spec ? mediaType : 'application/octet-stream');
  res.setHeader('content-length', String(body.length));
  res.setHeader('cache-control', 'private, no-store');
  res.setHeader('etag', `"${sha256}"`);
  const safeName = (filename ?? sha256).replace(/[^A-Za-z0-9._-]/g, '_');
  const inline = spec?.inline && ctx.query.get('download') !== '1';
  res.setHeader('content-disposition', `${inline ? 'inline' : 'attachment'}; filename="${safeName}"`);
  res.setHeader('x-frame-options', 'SAMEORIGIN');
  res.setHeader('content-security-policy', mediaType === 'application/pdf' || mediaType.startsWith('image/')
    ? "default-src 'none'; img-src 'self'; frame-ancestors 'self'"
    : "sandbox; default-src 'none'; frame-ancestors 'self'");
  await new Promise((resolve, reject) => {
    res.on('error', reject);
    res.on('close', resolve);
    res.end(body);
  });
}

export function registerEmploymentRoutes(define, { pool, storage, config }) {
  const keys = dataKeys(config);
  const org = '/api/v1/organisations/:orgId';
  const audit = (ctx, action, targetType, targetId, details) => recordAuditEvent(ctx.db, {
    action, organisationId: ctx.organisationId ?? null, actorUserId: ctx.user.id, targetType, targetId, requestId: ctx.requestId, ip: ctx.ip, details,
  });

  // ================================================================ employer

  define({
    method: 'POST', path: `${org}/employees/:employeeId/invitations`, auth: 'organisation', permission: P.EMPLOYEES_MANAGE,
    handler: async (ctx) => {
      const { email } = validate(await ctx.body(), INVITE_SHAPE);
      const inv = await createInvitation(ctx.db, ctx.organisationId, id(ctx.params.employeeId), email ?? null);
      await audit(ctx, 'invitation.created', 'invitation', inv.id, { employeeId: inv.employee_record_id });
      return created(toInvitationDto(inv));
    },
  });

  define({
    method: 'GET', path: `${org}/invitations`, auth: 'organisation', permission: P.EMPLOYEES_READ,
    handler: async (ctx) => {
      const employeeId = ctx.query.get('employeeId');
      if (employeeId && !isUuid(employeeId)) throw new ValidationError('The request is invalid.', [{ field: 'employeeId', message: 'must be a valid identifier' }]);
      return ok((await listInvitations(ctx.db, ctx.organisationId, { employeeId })).map(toInvitationDto));
    },
  });

  define({
    method: 'POST', path: `${org}/invitations/:invitationId/revoke`, auth: 'organisation', permission: P.EMPLOYEES_MANAGE,
    handler: async (ctx) => {
      const inv = await revokeInvitation(ctx.db, ctx.organisationId, id(ctx.params.invitationId));
      await audit(ctx, 'invitation.revoked', 'invitation', inv.id);
      return ok(toInvitationDto(inv));
    },
  });

  define({
    method: 'GET', path: `${org}/employment-links`, auth: 'organisation', permission: P.EMPLOYEES_READ,
    handler: async (ctx) => {
      const employeeId = ctx.query.get('employeeId');
      if (employeeId && !isUuid(employeeId)) throw new ValidationError('The request is invalid.', [{ field: 'employeeId', message: 'must be a valid identifier' }]);
      return ok((await listLinks(ctx.db, ctx.organisationId, { status: linkStatus(ctx), employeeId })).map(toLinkDto));
    },
  });

  for (const [action, shape] of [['verify', DECISION_SHAPE], ['reject', REQUIRED_NOTE_SHAPE], ['end', REQUIRED_NOTE_SHAPE]]) {
    define({
      method: 'POST', path: `${org}/employment-links/:linkId/${action}`, auth: 'organisation', permission: P.EMPLOYEES_MANAGE,
      handler: async (ctx) => {
        const { note } = validate(await ctx.body(), shape);
        const link = await decideLink(ctx.db, ctx.organisationId, id(ctx.params.linkId), action, note);
        await audit(ctx, `employment_link.${link.status}`, 'employment_link', link.id, { employeeId: link.employee_record_id });
        return ok(toLinkDto(link));
      },
    });
  }

  define({
    method: 'GET', path: `${org}/change-requests`, auth: 'organisation', permission: P.EMPLOYEES_READ,
    handler: async (ctx) => ok((await listChangeRequests(ctx.db, ctx.organisationId, { status: requestStatus(ctx) })).map(toChangeRequestDto)),
  });

  for (const [action, shape] of [['accept', DECISION_SHAPE], ['decline', REQUIRED_NOTE_SHAPE]]) {
    define({
      method: 'POST', path: `${org}/change-requests/:requestId/${action}`, auth: 'organisation', permission: P.EMPLOYEES_MANAGE,
      handler: async (ctx) => {
        const { note } = validate(await ctx.body(), shape);
        const cr = await resolveChangeRequest(ctx.db, ctx.organisationId, id(ctx.params.requestId), { accept: action === 'accept', note },
          (employeeId, changes) => updateEmployee(ctx.db, ctx.organisationId, employeeId, changes));
        await audit(ctx, `change_request.${cr.status}`, 'change_request', cr.id, { employeeId: cr.employee_record_id, field: cr.field });
        return ok(toChangeRequestDto(cr));
      },
    });
  }

  define({
    method: 'GET', path: `${org}/shared-evidence`, auth: 'organisation', permission: P.EMPLOYEES_READ,
    handler: async (ctx) => ok((await listSharedEvidence(ctx.db, ctx.organisationId)).map(toSharedEvidenceDto)),
  });

  define({
    method: 'GET', path: `${org}/shared-evidence/:shareId/content`, auth: 'organisation', permission: P.EMPLOYEES_READ,
    handler: async (ctx) => {
      const row = await getSharedEvidence(ctx.db, ctx.organisationId, id(ctx.params.shareId));
      await audit(ctx, 'evidence.viewed', 'evidence_share', row.share_id, { employeeId: row.employee_record_id });
      await sendEvidence(ctx, storage, keys, row);
    },
  });

  // ================================================================ the person

  define({
    method: 'POST', path: '/api/v1/me/invitations/accept', auth: 'user',
    handler: async (ctx) => {
      const r = await hitThrottle(pool, throttleKey('accept:user', ctx.user.id), { windowSeconds: 15 * 60, max: 20 });
      if (!r.allowed) throw new RateLimitedError(r.retryAfterSeconds);
      const { token } = validate(await ctx.body(), ACCEPT_SHAPE);
      const link = await acceptInvitation(ctx.db, token);
      if (!link) throw new ValidationError('This invitation is invalid, has already been used, has been withdrawn, or has expired. Ask the employer for a new one.', [{ field: 'token', message: 'cannot be used' }]);
      return created(toMyLinkDto(link, null));
    },
  });

  define({
    method: 'GET', path: '/api/v1/me/employment-links', auth: 'user',
    handler: async (ctx) => {
      const links = await listMyLinks(ctx.db);
      const out = [];
      for (const l of links) out.push(toMyLinkDto(l, l.status === 'verified' ? await getMyRecord(ctx.db, l) : null));
      return ok(out);
    },
  });

  define({
    method: 'POST', path: '/api/v1/me/employment-links/:linkId/leave', auth: 'user',
    handler: async (ctx) => {
      const link = await leaveLink(ctx.db, id(ctx.params.linkId));
      await audit(ctx, `employment_link.${link.status}`, 'employment_link', link.id, { organisationId: link.organisation_id });
      return ok(toMyLinkDto(link, null));
    },
  });

  define({
    method: 'POST', path: '/api/v1/me/employment-links/:linkId/change-requests', auth: 'user',
    handler: async (ctx) => {
      const input = validate(await ctx.body(), CHANGE_SHAPE);
      if (input.field === 'contact_email' && input.proposedValue) input.proposedValue = input.proposedValue.toLowerCase();
      if (!['other', 'preferred_name'].includes(input.field) && !input.proposedValue) {
        throw new ValidationError('The request is invalid.', [{ field: 'proposedValue', message: 'is required for this field' }]);
      }
      if (input.field === 'contact_email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.proposedValue)) {
        throw new ValidationError('The request is invalid.', [{ field: 'proposedValue', message: 'must be a valid email address' }]);
      }
      const cr = await createChangeRequest(ctx.db, id(ctx.params.linkId), input);
      await audit(ctx, 'change_request.created', 'change_request', cr.id, { organisationId: cr.organisation_id, field: cr.field });
      return created(toChangeRequestDto(cr));
    },
  });

  define({
    method: 'GET', path: '/api/v1/me/change-requests', auth: 'user',
    handler: async (ctx) => ok((await listMyChangeRequests(ctx.db)).map(toChangeRequestDto)),
  });

  define({
    method: 'POST', path: '/api/v1/me/change-requests/:requestId/withdraw', auth: 'user',
    handler: async (ctx) => ok(toChangeRequestDto(await withdrawChangeRequest(ctx.db, id(ctx.params.requestId)))),
  });

  define({
    method: 'GET', path: '/api/v1/me/qualifications', auth: 'user',
    handler: async (ctx) => ok((await listQualifications(ctx.db, { includeArchived: ctx.query.get('archived') === 'true' })).map(toQualificationDto)),
  });

  define({
    method: 'POST', path: '/api/v1/me/qualifications', auth: 'user',
    handler: async (ctx) => created(toQualificationDto(await createQualification(ctx.db, validate(await ctx.body(), QUALIFICATION_SHAPE)))),
  });

  define({
    method: 'PATCH', path: '/api/v1/me/qualifications/:qualificationId', auth: 'user',
    handler: async (ctx) => ok(toQualificationDto(await updateQualification(ctx.db, id(ctx.params.qualificationId), validate(await ctx.body(), QUALIFICATION_SHAPE, { partial: true })))),
  });

  define({
    method: 'POST', path: '/api/v1/me/qualifications/:qualificationId/archive', auth: 'user',
    handler: async (ctx) => ok(toQualificationDto(await archiveQualification(ctx.db, id(ctx.params.qualificationId)))),
  });

  define({
    method: 'GET', path: '/api/v1/me/evidence', auth: 'user',
    handler: async (ctx) => {
      const items = await listEvidence(ctx.db, { includeArchived: ctx.query.get('archived') === 'true' });
      const shares = await listMyShares(ctx.db);
      return ok(items.map((i) => ({ ...toEvidenceDto(i), shares: shares.filter((s) => s.evidence_item_id === i.id).map(toShareDto) })));
    },
  });

  // Raw upload: the body is the file. description (required) and qualificationId (optional) are query parameters.
  define({
    method: 'POST', path: '/api/v1/me/evidence', auth: 'user',
    handler: async (ctx) => {
      const meta = validate({
        description: ctx.query.get('description') ?? undefined,
        ...(ctx.query.get('qualificationId') ? { qualificationId: ctx.query.get('qualificationId') } : {}),
      }, { description: { type: 'string', required: true, max: 500 }, qualificationId: { type: 'uuid' } });
      const mediaType = parseMediaType(ctx.req.headers['content-type']);
      const rawName = ctx.req.headers['x-filename'];
      const filename = typeof rawName === 'string' && rawName.trim() ? decodeURIComponent(rawName).slice(0, 255) : null;
      const buffer = await ctx.rawBody(ctx.config.EVIDENCE_MAX_BYTES);
      const item = await createEvidence(ctx.db, storage, ctx.user.id, { ...meta, filename, mediaType, buffer }, { keys });
      return created(toEvidenceDto(item));
    },
  });

  define({
    method: 'GET', path: '/api/v1/me/evidence/:evidenceId/content', auth: 'user',
    handler: async (ctx) => {
      const item = await getMyEvidence(ctx.db, id(ctx.params.evidenceId));
      await sendEvidence(ctx, storage, keys, item);
    },
  });

  define({
    method: 'POST', path: '/api/v1/me/evidence/:evidenceId/archive', auth: 'user',
    handler: async (ctx) => ok(toEvidenceDto(await archiveEvidence(ctx.db, id(ctx.params.evidenceId)))),
  });

  define({
    method: 'POST', path: '/api/v1/me/evidence/:evidenceId/shares', auth: 'user',
    handler: async (ctx) => {
      const { linkId } = validate(await ctx.body(), SHARE_SHAPE);
      const share = await shareEvidence(ctx.db, id(ctx.params.evidenceId), linkId);
      await audit(ctx, 'evidence.shared', 'evidence_share', share.id, { organisationId: share.organisation_id });
      return created(toShareDto(share));
    },
  });

  define({
    method: 'POST', path: '/api/v1/me/evidence-shares/:shareId/revoke', auth: 'user',
    handler: async (ctx) => {
      const share = await revokeShare(ctx.db, id(ctx.params.shareId));
      await audit(ctx, 'evidence.share_revoked', 'evidence_share', share.id, { organisationId: share.organisation_id });
      return ok(toShareDto(share));
    },
  });
}

function toMyLinkDto(link, record) {
  return {
    id: link.id,
    organisationId: link.organisation_id,
    organisationName: link.organisation_name,
    // Set while the employer has closed its organisation and before it is deleted (ADR-0035).
    organisationDeleteAfter: link.organisation_delete_after ?? null,
    status: link.status,
    claimedAt: link.claimed_at,
    decidedAt: link.decided_at,
    decisionNote: link.decision_note,
    closedAt: link.closed_at,
    closeNote: link.close_note,
    closedByYou: link.closed_at ? Boolean(link.closed_by_me) : null,
    employee: record?.employee ? toEmployeeDto(record.employee) : null,
    employments: record ? record.employments.map(toEmploymentDto) : [],
  };
}
