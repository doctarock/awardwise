/**
 * Health endpoints for orchestrators and load balancers.
 *
 *  GET /health/live   process is up (no dependencies checked)
 *  GET /health/ready  database reachable and schema at the expected migration version
 *  GET /health/checks for an uptime monitor, with MONITOR_TOKEN: the worker, the queue
 *                     and recent failures as well (ADR-0031). Off unless the token is set.
 *
 * Responses never include connection strings, hostnames or error details.
 */
import { HttpResponse } from '#platform/http/responses.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { checkDatabase } from '#platform/db.js';
import { AuthenticationError, NotFoundError } from '#platform/errors.js';
import { operationalStatus } from '#platform/monitoring.js';

export async function readiness({ pool, expectedSchemaVersion }) {
  const checks = { database: 'fail', schema: 'fail' };
  try {
    await checkDatabase(pool);
    checks.database = 'ok';
    const { rows } = await pool.query('SELECT coalesce(max(version), 0) AS version FROM platform.schema_migrations');
    const current = Number(rows[0].version);
    checks.schema = current >= expectedSchemaVersion ? 'ok' : 'pending_migrations';
  } catch {
    // Details are logged by the caller; never exposed.
  }
  const ready = Object.values(checks).every((v) => v === 'ok');
  return { ready, checks };
}

export function registerHealthRoutes(router) {
  router.get('/health/live', () => ({ status: 'ok' }));

  router.get('/health/ready', async (ctx) => {
    const { ready, checks } = await readiness(ctx.services);
    if (!ready) ctx.log.warn('readiness check failed', { checks });
    return new HttpResponse(ready ? 200 : 503, { data: { status: ready ? 'ok' : 'unavailable', checks } });
  });

  router.get('/health/checks', async (ctx) => {
    const token = ctx.services.config?.MONITOR_TOKEN;
    if (!token) throw new NotFoundError();
    if (!tokenMatches(ctx.req.headers.authorization, token)) throw new AuthenticationError();
    const { checks } = await readiness(ctx.services);
    let more = { worker: 'unknown', queue: 'unknown', errors: 'unknown' };
    if (checks.database === 'ok' && checks.schema === 'ok') {
      try {
        more = (await operationalStatus(ctx.services.pool, ctx.services.config)).checks;
      } catch (err) {
        ctx.log.warn('monitoring check failed', { err: { name: err?.name, code: err?.code } });
      }
    }
    const all = { ...checks, ...more };
    const ok = Object.values(all).every((v) => v === 'ok');
    if (!ok) ctx.log.warn('monitoring check found a problem', { checks: all });
    return new HttpResponse(ok ? 200 : 503, { data: { status: ok ? 'ok' : 'problem', checks: all } });
  });
}

/** "Bearer <token>", compared without revealing how much of it matched. */
function tokenMatches(header, token) {
  const m = /^Bearer (\S+)$/.exec(header ?? '');
  if (!m) return false;
  const digest = (v) => createHash('sha256').update(v).digest();
  return timingSafeEqual(digest(m[1]), digest(token));
}
