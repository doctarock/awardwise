/**
 * Health endpoints for orchestrators and load balancers.
 *
 *  GET /health/live   process is up (no dependencies checked)
 *  GET /health/ready  database reachable and schema at the expected migration version
 *
 * Responses never include connection strings, hostnames or error details.
 */
import { HttpResponse } from '#platform/http/responses.js';
import { checkDatabase } from '#platform/db.js';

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
}
