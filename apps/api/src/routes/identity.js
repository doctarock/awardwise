/**
 * /api/v1/identity — accounts, login, sessions.
 *
 * Neither signing up nor signing in reveals whether an email address has an
 * account (ADR-0036).
 * With a second factor on (ADR-0032), the password alone gives a short
 * session that can only finish signing in.
 * Attempts are throttled per email and per client IP using a shared,
 * database-backed counter.
 */
import { withTransaction } from '#platform/db.js';
import {
  AuthenticationError, ConflictError, NotFoundError, RateLimitedError, ServiceUnavailableError, ValidationError,
} from '#platform/errors.js';
import { serializeCookie } from '#platform/http/cookies.js';
import { accepted, created, noContent, ok } from '#platform/http/responses.js';
import { isUuid, validate } from '#platform/validation.js';
import { recordAuditEvent } from '#audit/service.js';
import {
  authenticate, changePassword, clearThrottle, completeRegistration, createSession, getCurrentUser, hitThrottle,
  listSessions, REGISTRATION_TTL_MINUTES, revokeSession, startRegistration, toUserDto, updateProfile,
} from '#identity/service.js';
import { closeAccount, previewClosure } from '#identity/closure.js';
import {
  confirmSetup, disableSecondFactor, hasSecondFactor, regenerateRecoveryCodes, requireSecondFactor,
  secondFactorStatus, startSetup, verifySecondFactor,
} from '#identity/mfa.js';
import { issueEmailToken, resetPasswordWithToken, verifyEmailToken } from '#identity/email-tokens.js';
import { csrfTokenFor, SESSION_COOKIE, throttleKey } from '#identity/tokens.js';
import { listMyOrganisations, toOrganisationDto } from '#organisations/service.js';

export const LOGIN_LIMITS = {
  perEmail: { windowSeconds: 15 * 60, max: 10 },
  perIp: { windowSeconds: 15 * 60, max: 100 },
  register: { windowSeconds: 60 * 60, max: 20 },
  // Each sign-up sends an email to the address (ADR-0036)
  registerPerEmail: { windowSeconds: 60 * 60, max: 5 },
  // Email links (ADR-0013)
  verificationPerUser: { windowSeconds: 60 * 60, max: 5 },
  resetPerEmail: { windowSeconds: 60 * 60, max: 3 },
  resetPerIp: { windowSeconds: 60 * 60, max: 20 },
  // Closing an account asks for the password again (ADR-0029)
  closePerUser: { windowSeconds: 15 * 60, max: 5 },
  redeemPerIp: { windowSeconds: 15 * 60, max: 30 },
  // Codes from an authenticator app or recovery codes, and the password checks around them (ADR-0032)
  secondFactorPerUser: { windowSeconds: 15 * 60, max: 10 },
};

const INVALID_LINK = 'This link is invalid, has already been used, or has expired. Ask for a new one.';

const REGISTER_SHAPE = {
  email: { type: 'email', required: true },
  password: { type: 'string', required: true, trim: false, max: 1024 },
  displayName: { type: 'string', required: true, max: 200 },
};
const LOGIN_SHAPE = {
  email: { type: 'email', required: true },
  password: { type: 'string', required: true, trim: false, max: 1024 },
};
const CODE_FIELD = { type: 'string', max: 40 };
const PASSWORD_SHAPE = {
  currentPassword: { type: 'string', required: true, trim: false, max: 1024 },
  newPassword: { type: 'string', required: true, trim: false, max: 1024 },
  code: CODE_FIELD,
};
const CLOSE_SHAPE = { password: { type: 'string', required: true, trim: false, max: 1024 }, code: CODE_FIELD };
const CODE_SHAPE = { code: { ...CODE_FIELD, required: true } };
const SETUP_SHAPE = { password: { type: 'string', required: true, trim: false, max: 1024 } };
const DISABLE_SHAPE = { password: { type: 'string', required: true, trim: false, max: 1024 }, code: { ...CODE_FIELD, required: true } };
const PROFILE_SHAPE = { displayName: { type: 'string', required: true, max: 200 } };
const TOKEN_FIELD = { type: 'string', required: true, max: 100 };
const VERIFY_SHAPE = { token: TOKEN_FIELD };
const RESET_REQUEST_SHAPE = { email: { type: 'email', required: true } };
const RESET_SHAPE = { token: TOKEN_FIELD, newPassword: { type: 'string', required: true, trim: false, max: 1024 } };

function sessionCookie(config, token) {
  return serializeCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: config.PUBLIC_BASE_URL.startsWith('https:'),
    sameSite: 'Lax',
    path: '/',
    maxAge: config.SESSION_ABSOLUTE_TIMEOUT_HOURS * 3600,
  });
}

function clearedCookie(config) {
  return serializeCookie(SESSION_COOKIE, '', { httpOnly: true, secure: config.PUBLIC_BASE_URL.startsWith('https:'), sameSite: 'Lax', path: '/', maxAge: 0 });
}

async function enforce(pool, key, limit) {
  const r = await hitThrottle(pool, key, limit);
  if (!r.allowed) throw new RateLimitedError(r.retryAfterSeconds);
}

async function startSession(ctx, pool, userId, secondFactor) {
  const { token, session } = await createSession(pool, userId, {
    idleMinutes: ctx.config.SESSION_IDLE_TIMEOUT_MINUTES,
    absoluteHours: ctx.config.SESSION_ABSOLUTE_TIMEOUT_HOURS,
    userAgent: ctx.req.headers['user-agent'],
    ip: ctx.ip,
    secondFactor,
  });
  return { token, session, cookie: sessionCookie(ctx.config, token) };
}

/** Codes and the password checks around them are limited per person. */
const throttleSecondFactor = (pool, ctx) => enforce(pool, throttleKey('mfa:user', ctx.user.id), LOGIN_LIMITS.secondFactorPerUser);

export function registerIdentityRoutes(define, { pool, config }) {
  const scryptN = config.PASSWORD_SCRYPT_N;

  // Always 202, whether or not the address has an account (ADR-0036): the
  // email says which. The account is created when the emailed link is opened.
  define({
    method: 'POST', path: '/api/v1/identity/register', auth: 'public',
    handler: async (ctx) => {
      await enforce(pool, throttleKey('register:ip', ctx.ip), LOGIN_LIMITS.register);
      const input = validate(await ctx.body(), REGISTER_SHAPE);
      if (config.MAIL_DRIVER === 'disabled') {
        throw new ServiceUnavailableError('Creating an account needs email, which is not set up on this server.');
      }
      await enforce(pool, throttleKey('register:email', input.email), LOGIN_LIMITS.registerPerEmail);
      await startRegistration(pool, input, { scryptN });
      return accepted({ email: input.email, linkExpiresInHours: REGISTRATION_TTL_MINUTES / 60 });
    },
  });

  define({
    method: 'POST', path: '/api/v1/identity/register/complete', auth: 'public',
    handler: async (ctx) => {
      await enforce(pool, throttleKey('redeem:ip', ctx.ip), LOGIN_LIMITS.redeemPerIp);
      const { token } = validate(await ctx.body(), VERIFY_SHAPE);
      const user = await completeRegistration(pool, token);
      if (!user) throw new ValidationError(INVALID_LINK, [{ field: 'token', message: 'cannot be used' }]);
      const { token: sessionToken, session, cookie } = await startSession(ctx, pool, user.id);
      await recordAuditEvent(pool, { action: 'identity.registered', actorUserId: user.id, targetType: 'user', targetId: user.id, requestId: ctx.requestId, ip: ctx.ip });
      const res = created({ user: toUserDto(user), csrfToken: csrfTokenFor(sessionToken), sessionExpiresAt: session.absolute_expires_at });
      res.headers['set-cookie'] = cookie;
      return res;
    },
  });

  define({
    method: 'POST', path: '/api/v1/identity/login', auth: 'public',
    handler: async (ctx) => {
      const input = validate(await ctx.body(), LOGIN_SHAPE);
      const emailKey = throttleKey('login:email', input.email);
      await enforce(pool, throttleKey('login:ip', ctx.ip), LOGIN_LIMITS.perIp);
      await enforce(pool, emailKey, LOGIN_LIMITS.perEmail);

      const result = await authenticate(pool, input, { scryptN });
      if (!result.ok) {
        await recordAuditEvent(pool, {
          action: 'identity.login', outcome: 'failure', actorType: 'anonymous',
          targetType: result.userId ? 'user' : null, targetId: result.userId,
          requestId: ctx.requestId, ip: ctx.ip, details: { reason: result.reason },
        });
        throw new AuthenticationError('The email address or password is incorrect.');
      }
      await clearThrottle(pool, emailKey);
      const twoStep = await withTransaction(pool, (c) => hasSecondFactor(c, result.userId), { settings: { 'app.user_id': result.userId } });
      if (twoStep) {
        const { token, session, cookie } = await startSession(ctx, pool, result.userId, 'pending');
        await recordAuditEvent(pool, { action: 'identity.login', actorUserId: result.userId, targetType: 'session', targetId: session.id, requestId: ctx.requestId, ip: ctx.ip, details: { secondFactor: 'pending' } });
        return ok({ secondFactorRequired: true, csrfToken: csrfTokenFor(token), sessionExpiresAt: session.absolute_expires_at }, undefined, { 'set-cookie': cookie });
      }
      const { token, session, cookie } = await startSession(ctx, pool, result.userId);
      const user = await withTransaction(pool, getCurrentUser, { settings: { 'app.user_id': result.userId } });
      await recordAuditEvent(pool, { action: 'identity.login', actorUserId: result.userId, targetType: 'session', targetId: session.id, requestId: ctx.requestId, ip: ctx.ip });
      return ok({ user: toUserDto(user), csrfToken: csrfTokenFor(token), sessionExpiresAt: session.absolute_expires_at }, undefined, { 'set-cookie': cookie });
    },
  });

  define({
    method: 'POST', path: '/api/v1/identity/logout', auth: 'user', allowPending: true,
    handler: async (ctx) => {
      await revokeSession(ctx.db, ctx.session.sessionId, 'logout');
      await recordAuditEvent(ctx.db, { action: 'identity.logout', actorUserId: ctx.user.id, targetType: 'session', targetId: ctx.session.sessionId, requestId: ctx.requestId, ip: ctx.ip });
      const res = noContent();
      res.headers['set-cookie'] = clearedCookie(ctx.config);
      return res;
    },
  });

  define({
    method: 'GET', path: '/api/v1/identity/me', auth: 'user',
    handler: async (ctx) => {
      const user = await getCurrentUser(ctx.db);
      const orgs = await listMyOrganisations(ctx.db);
      const { rows: [staff] } = await ctx.db.query(
        'SELECT (SELECT role FROM identity.platform_admins WHERE user_id = app.current_user_id() AND revoked_at IS NULL) AS role, app.current_platform_role() IS NOT NULL AS active',
      );
      return ok({
        user: toUserDto(user),
        organisations: orgs.map(toOrganisationDto),
        platformRole: staff.role,
        // Staff without a verified second factor have no staff powers until they sign in with one.
        staffNeedsSecondFactor: Boolean(staff.role) && !staff.active,
        secondFactor: { ...(await secondFactorStatus(ctx.db)), sessionVerified: Boolean(ctx.session.secondFactorVerifiedAt) },
        csrfToken: csrfTokenFor(ctx.sessionToken),
        session: { id: ctx.session.sessionId, idleExpiresAt: ctx.session.idleExpiresAt, absoluteExpiresAt: ctx.session.absoluteExpiresAt },
      });
    },
  });

  define({
    method: 'PATCH', path: '/api/v1/identity/me', auth: 'user',
    handler: async (ctx) => {
      const input = validate(await ctx.body(), PROFILE_SHAPE);
      const user = await updateProfile(ctx.db, input);
      await recordAuditEvent(ctx.db, { action: 'identity.profile_updated', actorUserId: ctx.user.id, targetType: 'user', targetId: ctx.user.id, requestId: ctx.requestId, details: { fields: Object.keys(input) } });
      return ok({ user: toUserDto(user) });
    },
  });

  define({
    method: 'POST', path: '/api/v1/identity/password', auth: 'user',
    handler: async (ctx) => {
      await throttleSecondFactor(pool, ctx);
      const { code, ...input } = validate(await ctx.body(), PASSWORD_SHAPE);
      await requireSecondFactor(ctx.db, code, { config });
      const { revokedSessions } = await changePassword(ctx.db, { ...input, currentSessionId: ctx.session.sessionId }, { scryptN });
      await recordAuditEvent(ctx.db, { action: 'identity.password_changed', actorUserId: ctx.user.id, targetType: 'user', targetId: ctx.user.id, requestId: ctx.requestId, ip: ctx.ip, details: { revokedSessions } });
      return ok({ revokedSessions });
    },
  });

  define({
    method: 'GET', path: '/api/v1/identity/sessions', auth: 'user',
    handler: async (ctx) => {
      const rows = await listSessions(ctx.db);
      return ok(rows.map((s) => ({
        id: s.id, current: s.id === ctx.session.sessionId, createdAt: s.created_at, lastSeenAt: s.last_seen_at,
        idleExpiresAt: s.idle_expires_at, absoluteExpiresAt: s.absolute_expires_at, userAgent: s.user_agent, ipAddress: s.ip_address,
      })));
    },
  });

  define({
    method: 'DELETE', path: '/api/v1/identity/sessions/:sessionId', auth: 'user',
    handler: async (ctx) => {
      if (!isUuid(ctx.params.sessionId) || !(await revokeSession(ctx.db, ctx.params.sessionId, 'user_revoked'))) throw new NotFoundError();
      await recordAuditEvent(ctx.db, { action: 'identity.session_revoked', actorUserId: ctx.user.id, targetType: 'session', targetId: ctx.params.sessionId, requestId: ctx.requestId, ip: ctx.ip });
      return noContent();
    },
  });

  // ---------------------------------------------------------------- closing the account (ADR-0029)

  define({
    method: 'GET', path: '/api/v1/identity/closure', auth: 'user',
    handler: async (ctx) => ok(await previewClosure(ctx.db, { backupRetentionDays: ctx.config.BACKUP_RETENTION_DAYS })),
  });

  define({
    method: 'POST', path: '/api/v1/identity/closure', auth: 'user',
    handler: async (ctx) => {
      await enforce(pool, throttleKey('close:user', ctx.user.id), LOGIN_LIMITS.closePerUser);
      await throttleSecondFactor(pool, ctx);
      await closeAccount(ctx.db, validate(await ctx.body(), CLOSE_SHAPE), { config });
      // No address is recorded: closing has just removed the others.
      await recordAuditEvent(ctx.db, { action: 'identity.account_closed', actorUserId: ctx.user.id, targetType: 'user', targetId: ctx.user.id, requestId: ctx.requestId });
      return ok({ closed: true }, undefined, { 'set-cookie': clearedCookie(ctx.config) });
    },
  });

  // ---------------------------------------------------------------- second factor (ADR-0032)

  const S = '/api/v1/identity/second-factor';
  const auditUser = (ctx, action, details, db = ctx.db) => recordAuditEvent(db, {
    action, actorUserId: ctx.user.id, targetType: 'user', targetId: ctx.user.id, requestId: ctx.requestId, ip: ctx.ip, details,
  });

  define({
    method: 'GET', path: S, auth: 'user',
    handler: async (ctx) => ok(await secondFactorStatus(ctx.db)),
  });

  // Finish signing in. The session that passed only the password is replaced by a new one.
  define({
    method: 'POST', path: `${S}/verify`, auth: 'user', allowPending: true,
    handler: async (ctx) => {
      if (!ctx.session.secondFactorPending) throw new ConflictError('This session has already finished signing in.');
      await throttleSecondFactor(pool, ctx);
      const { code } = validate(await ctx.body(), CODE_SHAPE);
      const result = await verifySecondFactor(ctx.db, code, { config });
      if (!result?.method) {
        // Recorded outside the transaction, which is about to roll back.
        await auditUser(ctx, 'identity.second_factor_failed', { stage: 'sign_in' }, pool);
        if (result) throw new ConflictError('Two-step verification is no longer on for this account. Sign in again.');
        throw new ValidationError('That code is not right. Try the newest code from your app, or a recovery code.', [{ field: 'code', message: 'is not valid' }]);
      }
      await revokeSession(ctx.db, ctx.session.sessionId, 'second_factor');
      const { token, session, cookie } = await startSession(ctx, pool, ctx.user.id, 'verified');
      await auditUser(ctx, 'identity.second_factor_verified', { method: result.method, sessionId: session.id });
      const user = await getCurrentUser(ctx.db);
      const { recoveryCodesLeft } = await secondFactorStatus(ctx.db);
      return ok({ user: toUserDto(user), csrfToken: csrfTokenFor(token), sessionExpiresAt: session.absolute_expires_at, method: result.method, recoveryCodesLeft }, undefined, { 'set-cookie': cookie });
    },
  });

  define({
    method: 'POST', path: `${S}/setup`, auth: 'user',
    handler: async (ctx) => {
      await throttleSecondFactor(pool, ctx);
      const setup = await startSetup(ctx.db, validate(await ctx.body(), SETUP_SHAPE), { config, account: ctx.user.email });
      await auditUser(ctx, 'identity.second_factor_setup_started');
      return ok(setup);
    },
  });

  // Turning it on ends every other session, and this one is replaced by a verified one.
  define({
    method: 'POST', path: `${S}/confirm`, auth: 'user',
    handler: async (ctx) => {
      await throttleSecondFactor(pool, ctx);
      const { recoveryCodes } = await confirmSetup(ctx.db, validate(await ctx.body(), CODE_SHAPE), { config });
      const { rowCount: endedSessions } = await ctx.db.query(
        "UPDATE identity.sessions SET revoked_at = now(), revoked_reason = 'second_factor_changed' WHERE revoked_at IS NULL",
      );
      const { token, session, cookie } = await startSession(ctx, pool, ctx.user.id, 'verified');
      await auditUser(ctx, 'identity.second_factor_enabled', { endedSessions: endedSessions - 1 });
      return ok({ recoveryCodes, csrfToken: csrfTokenFor(token), sessionExpiresAt: session.absolute_expires_at }, undefined, { 'set-cookie': cookie });
    },
  });

  define({
    method: 'POST', path: `${S}/recovery-codes`, auth: 'user',
    handler: async (ctx) => {
      await throttleSecondFactor(pool, ctx);
      const result = await regenerateRecoveryCodes(ctx.db, validate(await ctx.body(), CODE_SHAPE), { config });
      await auditUser(ctx, 'identity.second_factor_recovery_codes_replaced');
      return ok(result);
    },
  });

  define({
    method: 'POST', path: `${S}/disable`, auth: 'user',
    handler: async (ctx) => {
      await throttleSecondFactor(pool, ctx);
      await disableSecondFactor(ctx.db, validate(await ctx.body(), DISABLE_SHAPE), { config });
      await auditUser(ctx, 'identity.second_factor_disabled');
      return ok({ enabled: false });
    },
  });

  // ---------------------------------------------------------------- email links (ADR-0013)

  define({
    method: 'POST', path: '/api/v1/identity/email-verification', auth: 'user',
    handler: async (ctx) => {
      const user = await getCurrentUser(ctx.db);
      if (user.email_verified_at) return ok({ alreadyVerified: true });
      await enforce(pool, throttleKey('verify:user', ctx.user.id), LOGIN_LIMITS.verificationPerUser);
      await issueEmailToken(ctx.db, ctx.user.id, 'verify_email');
      await recordAuditEvent(ctx.db, { action: 'identity.email_verification_requested', actorUserId: ctx.user.id, targetType: 'user', targetId: ctx.user.id, requestId: ctx.requestId, ip: ctx.ip });
      return accepted({ sent: true });
    },
  });

  define({
    method: 'POST', path: '/api/v1/identity/email-verification/confirm', auth: 'public',
    handler: async (ctx) => {
      await enforce(pool, throttleKey('redeem:ip', ctx.ip), LOGIN_LIMITS.redeemPerIp);
      const { token } = validate(await ctx.body(), VERIFY_SHAPE);
      const userId = await verifyEmailToken(pool, token);
      if (!userId) throw new ValidationError(INVALID_LINK, [{ field: 'token', message: 'cannot be used' }]);
      await recordAuditEvent(pool, { action: 'identity.email_verified', actorUserId: userId, targetType: 'user', targetId: userId, requestId: ctx.requestId, ip: ctx.ip });
      return ok({ verified: true });
    },
  });

  // Always 202, whether or not the address has an account, so the response
  // cannot be used to find out who is registered.
  define({
    method: 'POST', path: '/api/v1/identity/password-reset', auth: 'public',
    handler: async (ctx) => {
      await enforce(pool, throttleKey('reset:ip', ctx.ip), LOGIN_LIMITS.resetPerIp);
      const { email } = validate(await ctx.body(), RESET_REQUEST_SHAPE);
      await enforce(pool, throttleKey('reset:email', email), LOGIN_LIMITS.resetPerEmail);
      const { rows } = await pool.query('SELECT user_id, status FROM identity.get_login_candidate($1)', [email]);
      const candidate = rows[0];
      if (candidate?.status === 'active') {
        await withTransaction(pool, (c) => issueEmailToken(c, candidate.user_id, 'reset_password'), { settings: { 'app.user_id': candidate.user_id } });
      }
      await recordAuditEvent(pool, {
        action: 'identity.password_reset_requested', actorType: 'anonymous', targetType: candidate ? 'user' : null,
        targetId: candidate?.user_id ?? null, requestId: ctx.requestId, ip: ctx.ip, details: { sent: candidate?.status === 'active' },
      });
      return accepted({ message: 'If an account uses this address, a reset link is on its way.' });
    },
  });

  define({
    method: 'POST', path: '/api/v1/identity/password-reset/confirm', auth: 'public',
    handler: async (ctx) => {
      await enforce(pool, throttleKey('redeem:ip', ctx.ip), LOGIN_LIMITS.redeemPerIp);
      const { token, newPassword } = validate(await ctx.body(), RESET_SHAPE);
      const userId = await resetPasswordWithToken(pool, token, newPassword, { scryptN });
      if (!userId) throw new ValidationError(INVALID_LINK, [{ field: 'token', message: 'cannot be used' }]);
      await recordAuditEvent(pool, { action: 'identity.password_reset', actorUserId: userId, targetType: 'user', targetId: userId, requestId: ctx.requestId, ip: ctx.ip });
      return ok({ reset: true });
    },
  });
}
