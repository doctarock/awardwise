/**
 * Notification fan-out and email delivery jobs (ADR-0013).
 *
 *   notify.deliver           subscriber to outbox events: creates notifications
 *                            (idempotent per user, event and kind) and queues
 *                            emails for recipients who want them
 *   notify.send_email        sends one notification email
 *   notify.send_email_token  mints a single-use token, stores its hash, and
 *                            emails the verification or password-reset link
 *   notify.send_registration emails a sign-up its link, or, if the address
 *                            already has an account, a notice saying so (ADR-0036)
 *
 * Emails go only to active accounts. Notification emails go only to verified
 * addresses; token emails go to the address being verified or reset.
 *
 * SMTP is not transactional: if the process dies after a message is accepted
 * but before it is marked sent, the retry sends it again. For token emails the
 * retry mints a new token, so only the newest link works.
 */
import { enqueueJob, PermanentJobError } from '#platform/jobs.js';
import { hashSessionToken, newSessionToken } from '#identity/tokens.js';
import { isKind, NOTIFICATION_KINDS } from './kinds.js';
import { RENDERERS } from './renderers.js';
import { withNotifyRole } from './role.js';

export const DELIVER_JOB = 'notify.deliver';
export const SEND_EMAIL_JOB = 'notify.send_email';
export const SEND_EMAIL_TOKEN_JOB = 'notify.send_email_token';
export const SEND_INVITATION_JOB = 'notify.send_invitation';
export const SEND_REGISTRATION_JOB = 'notify.send_registration';
/** Every notification and email job runs on this queue (WORKER_QUEUES must include it). */
export const NOTIFY_QUEUE = 'notify';
const EMAIL_MAX_ATTEMPTS = 8;

const errorText = (err) => `${err?.name ?? 'Error'}: ${err?.message ?? String(err)}`.slice(0, 1000);

/** Queue an email for a new notification, if the person wants one and can receive it. */
async function queueNotificationEmail(c, mailer, { notificationId, userId, kind, subject }) {
  const u = (await c.query('SELECT email, status, email_verified_at FROM identity.users WHERE id = $1', [userId])).rows[0];
  if (!u || u.status !== 'active' || !u.email_verified_at) return false;
  const pref = (await c.query('SELECT email FROM notify.preferences WHERE user_id = $1 AND kind = $2', [userId, kind])).rows[0];
  if (!(pref ? pref.email : NOTIFICATION_KINDS[kind].email)) return false;
  const { rows } = await c.query(
    `INSERT INTO notify.email_messages (user_id, to_address, kind, subject, notification_id, status)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [userId, u.email, kind, subject, notificationId, mailer.enabled ? 'pending' : 'suppressed'],
  );
  if (mailer.enabled) {
    await enqueueJob(c, { type: SEND_EMAIL_JOB, queue: NOTIFY_QUEUE, idempotencyKey: rows[0].id, payload: { messageId: rows[0].id }, maxAttempts: EMAIL_MAX_ATTEMPTS });
  }
  return true;
}

/** Subscriber to every event that has a renderer. */
export function createDeliverHandler({ mailer }) {
  return async ({ job, pool, log }) => {
    const eventId = job.payload?.eventId;
    return withNotifyRole(pool, async (c) => {
      const event = (await c.query(
        `SELECT event_id, event_type, aggregate_type, aggregate_id, payload, organisation_id,
                extract(epoch FROM now() - occurred_at) AS age_seconds
           FROM platform.outbox_events WHERE event_id = $1`,
        [eventId],
      )).rows[0];
      if (!event) throw new PermanentJobError('The event does not exist.');
      const render = RENDERERS[event.event_type];
      if (!render) throw new PermanentJobError(`No notifications are defined for ${event.event_type}.`);

      const items = await render({ c, event, finalAttempt: job.attempts >= job.max_attempts });
      let notifications = 0;
      let emails = 0;
      for (const item of items) {
        if (!isKind(item.kind)) throw new PermanentJobError(`Unknown notification kind ${item.kind}.`);
        // Someone may have closed their account since the event.
        const recipients = (await c.query("SELECT id FROM identity.users WHERE id = ANY($1::uuid[]) AND status <> 'closed'", [[...new Set(item.recipients)]])).rows;
        for (const { id: userId } of recipients) {
          const created = (await c.query(
            `INSERT INTO notify.notifications (user_id, kind, title, body, link, source_event_id)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (user_id, source_event_id, kind) DO NOTHING RETURNING id`,
            [userId, item.kind, item.title.slice(0, 200), item.body.slice(0, 2000), item.link ?? null, event.event_id],
          )).rows[0];
          if (!created) continue;
          notifications += 1;
          if (await queueNotificationEmail(c, mailer, { notificationId: created.id, userId, kind: item.kind, subject: item.title.slice(0, 200) })) emails += 1;
        }
      }
      if (notifications) log.info('notifications created', { eventType: event.event_type, notifications, emails });
      return { eventId, notifications, emails };
    });
  };
}

export function notificationEmailText({ title, body, link }, baseUrl) {
  const origin = new URL(baseUrl).origin;
  return [
    title,
    '',
    body,
    '',
    ...(link ? [`Open it in AwardWise: ${origin}${link}`, ''] : []),
    `You can turn emails like this off at ${origin}/account/#/notifications`,
    '',
    'AwardWise',
  ].join('\n');
}

/**
 * Send, then record the outcome. A permanent refusal marks the message failed;
 * a transient one is retried by the job runtime until attempts run out.
 */
async function sendAndRecord({ pool, mailer, job, messageId, to, subject, text }) {
  try {
    const { messageId: providerId } = await mailer.send({ to, subject, text });
    await withNotifyRole(pool, (c) => c.query(
      `UPDATE notify.email_messages SET status = 'sent', sent_at = now(), attempts = attempts + 1, provider_message_id = $2, last_error = NULL
        WHERE id = $1`,
      [messageId, providerId?.slice(0, 300) ?? null],
    ));
    return { sent: true };
  } catch (err) {
    const permanent = Boolean(err?.permanent);
    const exhausted = job.attempts >= job.max_attempts;
    await withNotifyRole(pool, (c) => c.query(
      `UPDATE notify.email_messages SET attempts = attempts + 1, last_error = $2, status = CASE WHEN $3 THEN 'failed' ELSE status END
        WHERE id = $1`,
      [messageId, errorText(err), permanent || exhausted],
    ));
    if (permanent) throw new PermanentJobError(errorText(err));
    throw err;
  }
}

export function createSendEmailHandler({ mailer, config }) {
  return async ({ job, pool }) => {
    const messageId = job.payload?.messageId;
    const msg = await withNotifyRole(pool, async (c) => (await c.query(
      `SELECT m.id, m.to_address, m.subject, m.status, n.title, n.body, n.link
         FROM notify.email_messages m JOIN notify.notifications n ON n.id = m.notification_id
        WHERE m.id = $1`,
      [messageId],
    )).rows[0]);
    if (!msg) throw new PermanentJobError('The email message does not exist.');
    if (msg.status !== 'pending') return { skipped: msg.status };
    if (!mailer.enabled) {
      await withNotifyRole(pool, (c) => c.query("UPDATE notify.email_messages SET status = 'suppressed' WHERE id = $1", [messageId]));
      return { skipped: 'suppressed' };
    }
    return sendAndRecord({
      pool, mailer, job, messageId, to: msg.to_address, subject: msg.subject,
      text: notificationEmailText(msg, config.PUBLIC_BASE_URL),
    });
  };
}

const TOKEN_EMAILS = {
  verify_email: {
    subject: 'Confirm your email address for AwardWise',
    path: '/account/#/verify-email',
    text: (name, url, hours) => [
      `Hello ${name},`,
      '',
      'Please confirm that this is your email address by opening this link:',
      '',
      url,
      '',
      `The link works once and expires in ${hours} hours.`,
      'If you did not create an AwardWise account, you can ignore this email.',
      '',
      'AwardWise',
    ],
  },
  reset_password: {
    subject: 'Reset your AwardWise password',
    path: '/account/#/reset-password',
    text: (name, url, hours) => [
      `Hello ${name},`,
      '',
      'Someone asked to reset the password for your AwardWise account. To choose a new password, open this link:',
      '',
      url,
      '',
      `The link works once and expires in ${hours === 1 ? '1 hour' : `${hours} hours`}. Setting a new password signs you out everywhere.`,
      'If you did not ask for this, you can ignore this email: your password has not changed.',
      '',
      'AwardWise',
    ],
  },
};

/** Mint, store the hash, send. The token itself lives only in memory and in the email. */
export function createSendEmailTokenHandler({ mailer, config }) {
  return async ({ job, pool, log }) => {
    const tokenId = job.payload?.tokenId;
    const token = newSessionToken();
    const prepared = await withNotifyRole(pool, async (c) => {
      const t = (await c.query(
        `SELECT t.id, t.user_id, t.purpose, t.email, t.sent_at, t.used_at, t.revoked_at,
                t.expires_at <= now() AS expired, ceil(extract(epoch FROM t.expires_at - t.created_at) / 3600)::int AS hours,
                u.display_name, u.status
           FROM identity.email_tokens t JOIN identity.users u ON u.id = t.user_id
          WHERE t.id = $1`,
        [tokenId],
      )).rows[0];
      if (!t) throw new PermanentJobError('The email token does not exist.');
      if (t.sent_at || t.used_at || t.revoked_at || t.expired || t.status !== 'active') {
        return { skipped: t.sent_at ? 'already_sent' : 'no_longer_valid' };
      }
      const template = TOKEN_EMAILS[t.purpose];
      const existing = (await c.query('SELECT id, status FROM notify.email_messages WHERE email_token_id = $1', [t.id])).rows[0];
      const messageId = existing?.id ?? (await c.query(
        `INSERT INTO notify.email_messages (user_id, to_address, kind, subject, email_token_id, status)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [t.user_id, t.email, `identity.${t.purpose}`, template.subject, t.id, mailer.enabled ? 'pending' : 'suppressed'],
      )).rows[0].id;
      if (!mailer.enabled) return { skipped: 'suppressed' };
      await c.query('UPDATE identity.email_tokens SET token_hash = $2 WHERE id = $1', [t.id, hashSessionToken(token)]);
      return { messageId, to: t.email, template, name: t.display_name, hours: t.hours };
    });
    if (prepared.skipped) return prepared;

    const url = `${new URL(config.PUBLIC_BASE_URL).origin}${prepared.template.path}?token=${token}`;
    const result = await sendAndRecord({
      pool, mailer, job, messageId: prepared.messageId, to: prepared.to,
      subject: prepared.template.subject, text: prepared.template.text(prepared.name, url, prepared.hours).join('\n'),
    });
    await withNotifyRole(pool, (c) => c.query('UPDATE identity.email_tokens SET sent_at = now() WHERE id = $1 AND sent_at IS NULL', [tokenId]));
    log.info('email link sent', { tokenId });
    return result;
  };
}

/**
 * Invitation to connect an account to an employee record (ADR-0014). Like the
 * other links, the token is minted at send time and only its hash is kept.
 * The invited address may not have an account yet.
 */
export function createSendInvitationHandler({ mailer, config }) {
  return async ({ job, pool, log }) => {
    const invitationId = job.payload?.invitationId;
    const token = newSessionToken();
    const prepared = await withNotifyRole(pool, async (c) => {
      const inv = (await c.query(
        `SELECT i.organisation_id, i.id, i.email, i.sent_at, i.accepted_at, i.revoked_at, i.expires_at <= now() AS expired,
                ceil(extract(epoch FROM i.expires_at - now()) / 86400)::int AS days_left,
                coalesce(o.trading_name, o.legal_name) AS organisation_name, o.status AS organisation_status, u.display_name AS inviter
           FROM workforce.invitations i
           JOIN tenancy.organisations o ON o.id = i.organisation_id
           JOIN identity.users u ON u.id = i.created_by
          WHERE i.id = $1`,
        [invitationId],
      )).rows[0];
      if (!inv) throw new PermanentJobError('The invitation does not exist.');
      if (inv.sent_at || inv.accepted_at || inv.revoked_at || inv.expired || inv.organisation_status !== 'active') {
        return { skipped: inv.sent_at ? 'already_sent' : 'no_longer_valid' };
      }
      const subject = `${inv.organisation_name} invited you to AwardWise`.slice(0, 200);
      const existing = (await c.query('SELECT id FROM notify.email_messages WHERE invitation_id = $1', [inv.id])).rows[0];
      const messageId = existing?.id ?? (await c.query(
        `INSERT INTO notify.email_messages (user_id, to_address, kind, subject, invitation_id, status)
         VALUES (NULL, $1, 'workforce.invitation', $2, $3, $4) RETURNING id`,
        [inv.email, subject, inv.id, mailer.enabled ? 'pending' : 'suppressed'],
      )).rows[0].id;
      if (!mailer.enabled) return { skipped: 'suppressed' };
      await c.query('UPDATE workforce.invitations SET token_hash = $2 WHERE id = $1', [inv.id, hashSessionToken(token)]);
      return { messageId, inv, subject };
    });
    if (prepared.skipped) return prepared;

    const { inv } = prepared;
    const url = `${new URL(config.PUBLIC_BASE_URL).origin}/account/#/accept-invitation?token=${token}`;
    const text = [
      'Hello,',
      '',
      `${inv.inviter} at ${inv.organisation_name} invited you to connect your AwardWise account to their employee record of you.`,
      '',
      'AwardWise helps you understand the award that applies to your job and your rights at work. Your account belongs to you, not to the employer, and you keep it if you change jobs.',
      '',
      'To accept, open this link and sign in or create an account:',
      '',
      url,
      '',
      `Accepting asks ${inv.organisation_name} to confirm that the account is yours. Until they do, they see nothing in your account, and you see nothing of theirs. After that, you can see the employee record and employment details they hold about you. They see only what you choose to share.`,
      '',
      `The link works once and expires in ${inv.days_left === 1 ? '1 day' : `${inv.days_left} days`}.`,
      'If you do not know this organisation, ignore this email.',
      '',
      'AwardWise',
    ].join('\n');
    const result = await sendAndRecord({ pool, mailer, job, messageId: prepared.messageId, to: inv.email, subject: prepared.subject, text });
    await withNotifyRole(pool, (c) => c.query('UPDATE workforce.invitations SET sent_at = now() WHERE id = $1 AND sent_at IS NULL', [invitationId]));
    log.info('invitation sent', { invitationId });
    return result;
  };
}

/**
 * A sign-up (ADR-0036). Whether the address has an account is decided here, at
 * send time, so the API's answer never depends on it. A new address gets a
 * link that creates the account; one that has an account gets a notice with
 * no link. Neither email repeats the name typed in, which anyone could choose.
 */
export function createSendRegistrationHandler({ mailer, config }) {
  return async ({ job, pool, log }) => {
    const registrationId = job.payload?.registrationId;
    const token = newSessionToken();
    const prepared = await withNotifyRole(pool, async (c) => {
      const r = (await c.query(
        `SELECT id, email, sent_at, expires_at <= now() AS expired,
                ceil(extract(epoch FROM expires_at - created_at) / 3600)::int AS hours
           FROM identity.registrations WHERE id = $1`,
        [registrationId],
      )).rows[0];
      // Gone: the account was created from another link, or it expired and was deleted.
      if (!r) return { skipped: 'no_longer_valid' };
      if (r.sent_at || r.expired) return { skipped: r.sent_at ? 'already_sent' : 'no_longer_valid' };
      const account = (await c.query("SELECT id FROM identity.users WHERE email = $1 AND status <> 'closed'", [r.email])).rows[0];
      const kind = account ? 'identity.registration_existing' : 'identity.registration';
      const subject = account ? 'You already have an AwardWise account' : 'Finish creating your AwardWise account';
      const existing = (await c.query('SELECT id FROM notify.email_messages WHERE registration_id = $1', [r.id])).rows[0];
      const messageId = existing?.id ?? (await c.query(
        `INSERT INTO notify.email_messages (user_id, to_address, kind, subject, registration_id, status)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [account?.id ?? null, r.email, kind, subject, r.id, mailer.enabled ? 'pending' : 'suppressed'],
      )).rows[0].id;
      if (!mailer.enabled) return { skipped: 'suppressed' };
      if (!account) await c.query('UPDATE identity.registrations SET token_hash = $2 WHERE id = $1', [r.id, hashSessionToken(token)]);
      return { messageId, to: r.email, subject, account: Boolean(account), hours: r.hours };
    });
    if (prepared.skipped) return prepared;

    const origin = new URL(config.PUBLIC_BASE_URL).origin;
    const text = prepared.account
      ? [
        'Hello,',
        '',
        'Someone tried to create an AwardWise account with this email address, but it already has one.',
        '',
        `If it was you, sign in: ${origin}/account/#/sign-in`,
        `If you have forgotten your password, you can reset it: ${origin}/account/#/forgot-password`,
        '',
        'If it was not you, you can ignore this email. Nothing about your account has changed.',
        '',
        'AwardWise',
      ]
      : [
        'Hello,',
        '',
        'To finish creating your AwardWise account, open this link:',
        '',
        `${origin}/account/#/finish-registration?token=${token}`,
        '',
        `The link works once and expires in ${prepared.hours} hours.`,
        'If you did not try to create an AwardWise account, you can ignore this email: no account has been created.',
        '',
        'AwardWise',
      ];
    const result = await sendAndRecord({ pool, mailer, job, messageId: prepared.messageId, to: prepared.to, subject: prepared.subject, text: text.join('\n') });
    await withNotifyRole(pool, (c) => c.query('UPDATE identity.registrations SET sent_at = now() WHERE id = $1 AND sent_at IS NULL', [registrationId]));
    log.info('registration email sent', { registrationId });
    return result;
  };
}
