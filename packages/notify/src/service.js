/**
 * The notification board and email preferences, for the signed-in person.
 * Every query runs in the request transaction, where RLS limits rows to the
 * current user.
 */
import { NotFoundError } from '#platform/errors.js';
import { kindsFor, NOTIFICATION_KINDS } from './kinds.js';

export function toNotificationDto(row) {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    link: row.link,
    createdAt: row.created_at,
    readAt: row.read_at,
  };
}

/** Newest first, keyset-paginated by (created_at, id). */
export async function listNotifications(client, { limit, cursor, unreadOnly }) {
  const params = [limit + 1];
  const where = ['user_id = app.current_user_id()'];
  if (unreadOnly) where.push('read_at IS NULL');
  if (cursor?.t && cursor?.i) {
    params.push(cursor.t, cursor.i);
    where.push('(created_at, id) < ($2::timestamptz, $3::uuid)');
  }
  const { rows } = await client.query(
    `SELECT id, kind, title, body, link, created_at, read_at, created_at::text AS created_key FROM notify.notifications
      WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $1`,
    params,
  );
  return rows;
}

// created_key keeps microseconds (a JS Date would round them away and skip rows).
export const notificationCursor = (row) => ({ t: row.created_key, i: row.id });

export async function unreadCount(client) {
  const { rows } = await client.query('SELECT count(*)::int AS n FROM notify.notifications WHERE user_id = app.current_user_id() AND read_at IS NULL');
  return rows[0].n;
}

export async function markNotification(client, id, read) {
  const { rows } = await client.query(
    `UPDATE notify.notifications SET read_at = CASE WHEN $2 THEN coalesce(read_at, now()) END
      WHERE id = $1 AND user_id = app.current_user_id()
      RETURNING id, kind, title, body, link, created_at, read_at`,
    [id, read],
  );
  if (!rows[0]) throw new NotFoundError();
  return rows[0];
}

export async function markAllRead(client) {
  const { rowCount } = await client.query('UPDATE notify.notifications SET read_at = now() WHERE user_id = app.current_user_id() AND read_at IS NULL');
  return rowCount;
}

/** Every kind the person can receive, with their email choice (or the default). */
export async function listPreferences(client) {
  const { rows: [who] } = await client.query(
    `SELECT app.is_platform_admin() AS staff,
            EXISTS (SELECT 1 FROM tenancy.memberships WHERE user_id = app.current_user_id() AND status = 'active') AS member`,
  );
  const isStaff = who.staff;
  const { rows } = await client.query('SELECT kind, email FROM notify.preferences WHERE user_id = app.current_user_id()');
  const chosen = new Map(rows.map((r) => [r.kind, r.email]));
  return kindsFor({ isStaff, isMember: who.member }).map((k) => ({
    kind: k.kind,
    label: k.label,
    audience: k.audience,
    email: chosen.get(k.kind) ?? k.email,
    emailDefault: k.email,
    chosen: chosen.has(k.kind),
  }));
}

export async function setEmailPreference(client, kind, email) {
  if (!Object.hasOwn(NOTIFICATION_KINDS, kind)) throw new NotFoundError();
  await client.query(
    `INSERT INTO notify.preferences (user_id, kind, email) VALUES (app.current_user_id(), $1, $2)
     ON CONFLICT (user_id, kind) DO UPDATE SET email = EXCLUDED.email`,
    [kind, email],
  );
}

/** Email delivery log for operations (platform administrators; RLS enforces it). */
export async function listEmailMessages(client, { limit }) {
  const { rows } = await client.query(
    `SELECT id, user_id, to_address, kind, subject, status, attempts, last_error, created_at, sent_at
       FROM notify.email_messages ORDER BY created_at DESC LIMIT $1`,
    [limit],
  );
  return rows;
}
