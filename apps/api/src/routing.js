/**
 * Declarative route definitions with authentication, authorisation and
 * tenant context applied uniformly.
 *
 *   auth: 'public'        no session required
 *   auth: 'user'          valid session; transaction context app.user_id
 *   auth: 'organisation'  valid session + active membership of :orgId, which is not closed, + `permission`;
 *                         transaction context app.user_id + app.organisation_id
 *
 * The handler of an authenticated route receives `ctx.db`: a client inside a
 * transaction with the RLS context set. The transaction commits only after
 * the handler returns, and the response is sent after the commit.
 *
 * Unsafe methods (POST/PUT/PATCH/DELETE) are additionally protected against
 * CSRF: the Origin header, when present, must match PUBLIC_BASE_URL, and
 * session-authenticated requests must carry x-csrf-token.
 *
 * Non-members get 404 (not 403) for organisation routes, so the existence of
 * other organisations is not revealed.
 *
 * Second factor (ADR-0032): a session that has passed only the password is
 * refused everywhere except routes declared `allowPending` (finishing sign-in,
 * signing out). Staff powers need a verified second factor: the transaction
 * setting app.staff_verified is 'on' only then (or when MFA_REQUIRE_STAFF is
 * off), and app.current_platform_role() answers only when it is.
 */
import { mapDatabaseError, withTransaction } from '#platform/db.js';
import { AuthenticationError, ForbiddenError, NotFoundError } from '#platform/errors.js';
import { parseCookies } from '#platform/http/cookies.js';
import { isUuid } from '#platform/validation.js';
import { csrfTokenMatches, SESSION_COOKIE } from '#identity/tokens.js';
import { resolveSession } from '#identity/service.js';
import { SecondFactorRequiredError } from '#identity/mfa.js';
import { getMembership } from '#organisations/service.js';
import { allPlatformPermissions, platformRoleHas } from '#knowledgebase/platform-roles.js';

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
export const AUTH_LEVELS = ['public', 'user', 'organisation', 'platform'];

export function sessionTokenFrom(req) {
  return parseCookies(req.headers.cookie)[SESSION_COOKIE] ?? null;
}

function checkOrigin(ctx) {
  const origin = ctx.req.headers.origin;
  if (origin && origin !== new URL(ctx.config.PUBLIC_BASE_URL).origin) {
    throw new ForbiddenError('Cross-origin requests are not allowed.');
  }
}

/**
 * @param {ReturnType<import('#platform/http/router.js').createRouter>} router
 * @param {{ pool: import('pg').Pool, config: object, catalog: object }} deps
 */
export function createRouteDefiner(router, { pool, config, catalog }) {
  return function define({ method, path, auth, permission, handler, allowPending = false }) {
    if (!AUTH_LEVELS.includes(auth)) throw new Error(`Route ${method} ${path} must declare auth: ${AUTH_LEVELS.join('|')}`);
    if (auth === 'organisation') {
      if (!path.includes(':orgId')) throw new Error(`Organisation route ${path} must include :orgId`);
      if (!permission || !catalog.permissions.includes(permission)) {
        throw new Error(`Organisation route ${method} ${path} must declare a known permission (got ${permission})`);
      }
    }
    if (auth === 'platform' && (!permission || !allPlatformPermissions().includes(permission))) {
      throw new Error(`Platform route ${method} ${path} must declare a known platform permission (got ${permission})`);
    }

    const wrapped = async (ctx) => {
      if (UNSAFE.has(method)) checkOrigin(ctx);
      if (auth === 'public') return handler(ctx);

      const token = sessionTokenFrom(ctx.req);
      const session = token ? await resolveSession(pool, token, { idleMinutes: config.SESSION_IDLE_TIMEOUT_MINUTES }) : null;
      if (!session) throw new AuthenticationError();
      if (session.secondFactorPending && !allowPending) throw new SecondFactorRequiredError();
      if (UNSAFE.has(method) && !csrfTokenMatches(token, ctx.req.headers['x-csrf-token'])) {
        throw new ForbiddenError('A valid CSRF token is required.');
      }

      const staffVerified = Boolean(session.secondFactorVerifiedAt) || !config.MFA_REQUIRE_STAFF;
      const settings = { 'app.user_id': session.user.id, 'app.request_id': ctx.requestId, 'app.staff_verified': staffVerified ? 'on' : 'off' };
      let organisationId = null;
      if (auth === 'organisation') {
        organisationId = ctx.params.orgId;
        if (!isUuid(organisationId)) throw new NotFoundError();
        settings['app.organisation_id'] = organisationId;
      }

      try {
        return await withTransaction(
          pool,
          async (db) => {
            const routeCtx = { ...ctx, db, session, sessionToken: token, user: session.user, organisationId };
            if (auth === 'organisation') {
              const membership = await getMembership(db, organisationId, session.user.id);
              if (!membership || membership.status !== 'active') throw new NotFoundError();
              // The same test the row policies use: a closed organisation is nobody's context (ADR-0035).
              const { rows: [inContext] } = await db.query('SELECT app.current_organisation_id() AS id');
              if (!inContext.id) throw new NotFoundError();
              if (!catalog.has(membership.role_key, permission)) {
                ctx.log.info('permission denied', { permission, role: membership.role_key });
                throw new ForbiddenError();
              }
              routeCtx.membership = membership;
            }
            if (auth === 'platform') {
              // Hide the admin API from non-staff (404), and check the specific permission (403).
              const { rows } = await db.query('SELECT app.current_platform_role() AS role');
              const role = rows[0].role;
              if (!role) {
                // Staff without a verified second factor are told why; everyone else gets 404.
                const staff = await db.query('SELECT 1 FROM identity.platform_admins WHERE user_id = $1 AND revoked_at IS NULL', [session.user.id]);
                if (staff.rows.length) throw new SecondFactorRequiredError('AwardWise staff pages need two-step verification. Turn it on in your account, then sign in again.', 403);
                throw new NotFoundError();
              }
              if (!platformRoleHas(role, permission)) {
                ctx.log.info('platform permission denied', { permission, role });
                throw new ForbiddenError();
              }
              routeCtx.platformRole = role;
            }
            return handler(routeCtx);
          },
          { settings },
        );
      } catch (err) {
        throw mapDatabaseError(err);
      }
    };

    router.add(method, path, wrapped, { auth, permission: permission ?? null, allowPending });
  };
}
