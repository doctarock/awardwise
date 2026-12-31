/**
 * API application assembly. Builds the router from domain route modules and
 * returns a node:http request handler. Kept separate from server.js so tests
 * can construct the app with injected dependencies.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHttpHandler } from '#platform/http/handler.js';
import { createRateLimiter } from '#platform/http/rate-limit.js';
import { createRouter } from '#platform/http/router.js';
import { createStorage } from '#platform/storage.js';
import { createErrorReporter } from '#platform/monitoring.js';
import { loadPermissionCatalog } from '#organisations/permissions.js';
import { createRouteDefiner } from './routing.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerIdentityRoutes } from './routes/identity.js';
import { registerIngestRoutes } from './routes/ingest.js';
import { registerKnowledgebaseRoutes } from './routes/knowledgebase.js';
import { registerEmploymentRoutes } from './routes/employment.js';
import { registerMetaRoutes } from './routes/meta.js';
import { registerNotificationRoutes } from './routes/notifications.js';
import { registerOrganisationRoutes } from './routes/organisations.js';
import { registerWorkforceRoutes } from './routes/workforce.js';
import { registerRuleRoutes } from './routes/rules.js';
import { registerClassificationRoutes } from './routes/classification.js';
import { registerInvestigationRoutes } from './routes/investigations.js';
import { registerComplianceRoutes } from './routes/compliance.js';
import { registerProgressionRoutes } from './routes/progression.js';
import { registerPortalRoutes } from './routes/portal.js';
import { registerEmployeeRoutes } from './routes/employee.js';
import { registerPayrollRoutes } from './routes/payroll.js';
import { registerOperationsRoutes } from './routes/operations.js';

const SITE_DIR = fileURLToPath(new URL('../../site/public/', import.meta.url));
const ADMIN_DIR = fileURLToPath(new URL('../../admin/public/', import.meta.url));
const ACCOUNT_DIR = fileURLToPath(new URL('../../account/public/', import.meta.url));
const PORTAL_DIR = fileURLToPath(new URL('../../portal/public/', import.meta.url));
const EMPLOYEE_DIR = fileURLToPath(new URL('../../employee/public/', import.meta.url));
const OPENAPI_PATH = fileURLToPath(new URL('../../../docs/api/openapi.json', import.meta.url));

/**
 * @param {{
 *   config: object,
 *   logger: object,
 *   pool: import('pg').Pool,
 *   expectedSchemaVersion: number,
 *   version?: string,
 *   storage?: ReturnType<typeof createStorage>,
 *   errorReporter?: ReturnType<typeof createErrorReporter> | null,
 * }} deps
 */
export async function createApp({ config, logger, pool, expectedSchemaVersion, version = '0.0.0', storage = createStorage(config), errorReporter }) {
  const reporter = errorReporter === undefined ? createErrorReporter({ pool, logger, service: 'api', version }) : errorReporter;
  const router = createRouter();
  const openapi = JSON.parse(await readFile(OPENAPI_PATH, 'utf8'));
  const catalog = await loadPermissionCatalog(pool);
  const services = { pool, expectedSchemaVersion, version, openapi, config };

  // Infrastructure routes (no session, not tenant data).
  registerHealthRoutes(router);
  registerMetaRoutes(router);
  for (const r of router.routes) r.options.auth = 'public';

  const define = createRouteDefiner(router, { pool, config, catalog });
  registerIdentityRoutes(define, { pool, config });
  registerOrganisationRoutes(define, { catalog, pool, config });
  registerWorkforceRoutes(define);
  registerEmploymentRoutes(define, { pool, storage, config });
  registerKnowledgebaseRoutes(define, { storage });
  registerIngestRoutes(define);
  registerNotificationRoutes(define);
  registerRuleRoutes(define);
  registerClassificationRoutes(define);
  registerInvestigationRoutes(define);
  registerComplianceRoutes(define);
  registerProgressionRoutes(define);
  registerPortalRoutes(define, { catalog });
  registerEmployeeRoutes(define);
  registerPayrollRoutes(define, { catalog, config });
  registerOperationsRoutes(define, { config });

  const rateLimiter = createRateLimiter({ windowMs: config.RATE_LIMIT_WINDOW_MS, max: config.RATE_LIMIT_MAX });
  const handler = createHttpHandler({
    router,
    logger,
    config,
    rateLimiter,
    services,
    errorReporter: reporter,
    staticRoots: [
      { prefix: '/admin/', dir: ADMIN_DIR },
      { prefix: '/account/', dir: ACCOUNT_DIR },
      { prefix: '/portal/', dir: PORTAL_DIR },
      { prefix: '/my/', dir: EMPLOYEE_DIR },
      { prefix: '/', dir: SITE_DIR },
    ],
  });
  return {
    handler,
    router,
    catalog,
    errorReporter: reporter,
    /** Stops the rate limiter and writes any error reports still collected. */
    close: async () => {
      rateLimiter.stop();
      await reporter?.stop();
    },
  };
}
