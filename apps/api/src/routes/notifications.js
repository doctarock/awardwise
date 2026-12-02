/**
 * /api/v1/notifications — the signed-in person's notification board and
 * email preferences (ADR-0013). Every route is scoped to the current user by
 * RLS; there is no way to address another person's notifications.
 */
import { NotFoundError, ValidationError } from '#platform/errors.js';
import { noContent, ok } from '#platform/http/responses.js';
import { pageResult, parsePagination } from '#platform/http/pagination.js';
import { isUuid, validate } from '#platform/validation.js';
import { PLATFORM_PERMISSIONS as PP } from '#knowledgebase/platform-roles.js';
import {
  listEmailMessages, listNotifications, listPreferences, markAllRead, markNotification, notificationCursor,
  setEmailPreference, toNotificationDto, unreadCount,
} from '#notify/service.js';

const PREFERENCE_SHAPE = { email: { type: 'boolean', required: true } };

export function registerNotificationRoutes(define) {
  const base = '/api/v1/notifications';

  define({
    method: 'GET', path: base, auth: 'user',
    handler: async (ctx) => {
      const { limit, cursor } = parsePagination(ctx.query);
      const unread = ctx.query.get('unread');
      if (unread !== null && !['true', 'false'].includes(unread)) {
        throw new ValidationError('The request is invalid.', [{ field: 'unread', message: 'must be true or false' }]);
      }
      const rows = await listNotifications(ctx.db, { limit, cursor, unreadOnly: unread === 'true' });
      const { items, meta } = pageResult(rows, limit, notificationCursor);
      return ok(items.map(toNotificationDto), { ...meta, unread: await unreadCount(ctx.db) });
    },
  });

  define({
    method: 'GET', path: `${base}/summary`, auth: 'user',
    handler: async (ctx) => ok({ unread: await unreadCount(ctx.db) }),
  });

  for (const [action, read] of [['read', true], ['unread', false]]) {
    define({
      method: 'POST', path: `${base}/:notificationId/${action}`, auth: 'user',
      handler: async (ctx) => {
        if (!isUuid(ctx.params.notificationId)) throw new NotFoundError();
        return ok(toNotificationDto(await markNotification(ctx.db, ctx.params.notificationId, read)));
      },
    });
  }

  define({
    method: 'POST', path: `${base}/read-all`, auth: 'user',
    handler: async (ctx) => ok({ updated: await markAllRead(ctx.db) }),
  });

  define({
    method: 'GET', path: `${base}/preferences`, auth: 'user',
    handler: async (ctx) => ok(await listPreferences(ctx.db)),
  });

  define({
    method: 'PUT', path: `${base}/preferences/:kind`, auth: 'user',
    handler: async (ctx) => {
      const { email } = validate(await ctx.body(), PREFERENCE_SHAPE);
      await setEmailPreference(ctx.db, ctx.params.kind, email);
      return noContent();
    },
  });

  // Delivery log, for operations. RLS limits it to platform administrators as well.
  define({
    method: 'GET', path: '/api/v1/admin/email-messages', auth: 'platform', permission: PP.AUDIT_READ,
    handler: async (ctx) => {
      const { limit } = parsePagination(ctx.query);
      const rows = await listEmailMessages(ctx.db, { limit });
      return ok(rows.map((m) => ({
        id: m.id, userId: m.user_id, toAddress: m.to_address, kind: m.kind, subject: m.subject, status: m.status,
        attempts: m.attempts, lastError: m.last_error, createdAt: m.created_at, sentAt: m.sent_at,
      })));
    },
  });
}
