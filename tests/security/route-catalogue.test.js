/**
 * Every API route must declare how it is protected. Adding a route without
 * an auth level, or an organisation route without a known permission, fails
 * here (and at startup).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { PERMISSIONS } from '#organisations/permissions.js';
import { allPlatformPermissions } from '#knowledgebase/platform-roles.js';
import { appPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';

let pool;
let api;

before(async () => {
  await resetTestDatabase();
  pool = appPool();
  api = await startApi(pool);
});
after(async () => {
  await api.stop();
  await pool.end();
});

/** Routes intentionally reachable without a session. Changing this list needs review. */
const PUBLIC_ROUTES = [
  'GET /api/v1',
  'GET /api/v1/openapi.json',
  'GET /health/checks',
  'GET /health/live',
  'GET /health/ready',
  'POST /api/v1/identity/email-verification/confirm',
  'POST /api/v1/identity/login',
  'POST /api/v1/identity/password-reset',
  'POST /api/v1/identity/password-reset/confirm',
  'POST /api/v1/identity/register',
  'POST /api/v1/identity/register/complete', // ADR-0036: the emailed link creates the account
];

test('every route declares an auth level', () => {
  for (const r of api.app.router.routes) {
    assert.ok(['public', 'user', 'organisation', 'platform'].includes(r.options.auth), `${r.method} ${r.pattern}`);
  }
});

test('public routes match the reviewed list', () => {
  const pub = api.app.router.routes.filter((r) => r.options.auth === 'public').map((r) => `${r.method} ${r.pattern}`).sort();
  assert.deepEqual(pub, [...PUBLIC_ROUTES].sort());
});

test('organisation routes are tenant-scoped and declare a catalogued permission', () => {
  const orgRoutes = api.app.router.routes.filter((r) => r.options.auth === 'organisation');
  assert.ok(orgRoutes.length > 10);
  for (const r of orgRoutes) {
    assert.ok(r.pattern.startsWith('/api/v1/organisations/:orgId'), r.pattern);
    assert.ok(api.app.catalog.permissions.includes(r.options.permission), `${r.method} ${r.pattern}: ${r.options.permission}`);
  }
  // Any route under an organisation path must be organisation-authenticated, except these reviewed ones.
  // Reopening (ADR-0035): a closed organisation is nobody's context, so it acts for the signed-in user;
  // tenancy.reopen_organisation() checks that they are an active owner.
  const REVIEWED = ['POST /api/v1/organisations/:orgId/reopen'];
  const misfiled = api.app.router.routes.filter((r) => r.pattern.includes(':orgId') && r.options.auth !== 'organisation' && !REVIEWED.includes(`${r.method} ${r.pattern}`));
  assert.deepEqual(misfiled, []);
  for (const route of REVIEWED) assert.ok(api.app.router.routes.some((r) => `${r.method} ${r.pattern}` === route && r.options.auth === 'user'), route);
});

test('unsafe organisation routes require a *.manage permission', () => {
  for (const r of api.app.router.routes.filter((x) => x.options.auth === 'organisation' && x.method !== 'GET')) {
    assert.match(r.options.permission, /\.manage$/, `${r.method} ${r.pattern}`);
  }
});

/** Platform permissions that only grant reading. No unsafe method may be guarded by one of these. */
const READ_ONLY_PLATFORM_PERMISSIONS = ['kb.read', 'ingest.read', 'platform_audit.read', 'operations.read'];

test('admin routes are platform-authenticated, and their unsafe methods need more than read rights', () => {
  for (const p of allPlatformPermissions().filter((x) => x.endsWith('.read'))) {
    assert.ok(READ_ONLY_PLATFORM_PERMISSIONS.includes(p), `${p} must be listed as read-only`);
  }
  const admin = api.app.router.routes.filter((r) => r.pattern.startsWith('/api/v1/admin'));
  assert.ok(admin.length > 10);
  for (const r of admin) {
    assert.equal(r.options.auth, 'platform', `${r.method} ${r.pattern}`);
    assert.ok(allPlatformPermissions().includes(r.options.permission), `${r.method} ${r.pattern}`);
    if (r.method !== 'GET') assert.ok(!READ_ONLY_PLATFORM_PERMISSIONS.includes(r.options.permission), `${r.method} ${r.pattern}`);
  }
  const misfiled = api.app.router.routes.filter((r) => r.options.auth === 'platform' && !r.pattern.startsWith('/api/v1/admin/'));
  assert.deepEqual(misfiled, []);
});

test('permission constants used in code exist in the database catalogue', () => {
  for (const p of Object.values(PERMISSIONS)) assert.ok(api.app.catalog.permissions.includes(p), p);
});

test('every authenticated route rejects anonymous requests', async () => {
  const c = api.client();
  for (const r of api.app.router.routes.filter((x) => x.options.auth !== 'public')) {
    const path = r.pattern.replace(/:[a-zA-Z]+/g, '00000000-0000-4000-8000-000000000001');
    const res = await c.request(r.method, path, r.method === 'GET' || r.method === 'DELETE' ? undefined : {});
    assert.equal(res.status, 401, `${r.method} ${r.pattern} returned ${res.status}`);
  }
});
