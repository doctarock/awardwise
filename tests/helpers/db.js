/**
 * Integration-test database helpers.
 *
 * Integration tests need a real PostgreSQL. They use two connections to a
 * dedicated test database:
 *   TEST_MIGRATION_DATABASE_URL  schema owner: resets schemas and runs migrations
 *   TEST_DATABASE_URL            application role: what the code under test uses
 *
 * The database name MUST end in "_test"; resetTestDatabase drops every
 * non-system schema in it. Missing configuration fails the suite loudly —
 * integration tests are never silently skipped.
 */
import pg from 'pg';
import { createPool } from '#platform/db.js';
import { migrateUp } from '#platform/migrations.js';

export function testUrls() {
  const appUrl = process.env.TEST_DATABASE_URL;
  const ownerUrl = process.env.TEST_MIGRATION_DATABASE_URL;
  if (!appUrl || !ownerUrl) {
    throw new Error(
      'Integration tests require TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL (see .env.example). ' +
        'Start Postgres with `npm run db:up`.',
    );
  }
  for (const u of [appUrl, ownerUrl]) {
    const name = new URL(u).pathname.slice(1);
    if (!name.endsWith('_test')) throw new Error(`Refusing to use database "${name}": test database names must end in _test`);
  }
  return { appUrl, ownerUrl };
}

export function ownerPool() {
  return createPool({ connectionString: testUrls().ownerUrl, max: 2, applicationName: 'awardwise-test-owner' });
}

export function appPool(max = 5) {
  return createPool({ connectionString: testUrls().appUrl, max, applicationName: 'awardwise-test-app' });
}

/** Drop every AwardWise schema and re-run all migrations. */
export async function resetTestDatabase() {
  const pool = ownerPool();
  try {
    const { rows } = await pool.query(
      `SELECT nspname FROM pg_namespace
        WHERE nspname NOT LIKE 'pg\\_%' AND nspname NOT IN ('information_schema', 'public')`,
    );
    for (const { nspname } of rows) {
      await pool.query(`DROP SCHEMA ${pg.escapeIdentifier(nspname)} CASCADE`);
    }
    await migrateUp(pool);
  } finally {
    await pool.end();
  }
}

/** Tables seeded by migrations (reference catalogues) and never truncated. */
const MIGRATION_SEEDED = new Set(['platform.schema_migrations', 'tenancy.roles', 'tenancy.permissions', 'tenancy.role_permissions']);

/** Remove all rows from every AwardWise table except migration-seeded catalogues. */
export async function truncateAll() {
  const pool = ownerPool();
  try {
    const { rows } = await pool.query(
      `SELECT format('%I.%I', schemaname, tablename) AS t, schemaname || '.' || tablename AS name
         FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema', 'public')`,
    );
    const tables = rows.filter((r) => !MIGRATION_SEEDED.has(r.name)).map((r) => r.t);
    if (tables.length) await pool.query(`TRUNCATE ${tables.join(', ')} RESTART IDENTITY CASCADE`);
  } finally {
    await pool.end();
  }
}

/** Remove rows from platform tables between tests (owner connection). */
export async function truncatePlatformTables() {
  const pool = ownerPool();
  try {
    await pool.query('TRUNCATE platform.jobs, platform.outbox_events RESTART IDENTITY');
  } finally {
    await pool.end();
  }
}
