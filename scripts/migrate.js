/**
 * Migration CLI.
 *
 *   node scripts/migrate.js up       apply pending migrations
 *   node scripts/migrate.js status   list applied and pending migrations
 *
 * Connects with MIGRATION_DATABASE_URL (the schema-owner role), never the
 * application role. Migrations grant the application role only the
 * privileges it needs.
 */
import { ConfigError, loadConfig, redactUrl } from '#platform/config.js';
import { createPool } from '#platform/db.js';
import { createLogger } from '#platform/logger.js';
import { migrateUp, migrationStatus } from '#platform/migrations.js';

const command = process.argv[2] ?? 'up';
if (!['up', 'status'].includes(command)) {
  process.stderr.write('Usage: node scripts/migrate.js <up|status>\n');
  process.exit(64);
}

let config;
try {
  config = loadConfig(process.env, { require: ['MIGRATION_DATABASE_URL'], optional: ['DATABASE_URL'] });
} catch (err) {
  if (err instanceof ConfigError) {
    process.stderr.write(err.message + '\n');
    process.exit(78);
  }
  throw err;
}

const logger = createLogger({ level: config.LOG_LEVEL, base: { service: 'migrate' } });
const pool = createPool(
  { connectionString: config.MIGRATION_DATABASE_URL, ssl: config.DATABASE_SSL, max: 1, statementTimeoutMs: 600_000, applicationName: 'awardwise-migrate' },
  logger,
);

try {
  logger.info('connecting', { database: redactUrl(config.MIGRATION_DATABASE_URL) });
  if (command === 'up') {
    const { applied } = await migrateUp(pool, { logger });
    logger.info(applied.length ? 'migrations applied' : 'database is up to date', { applied });
  } else {
    const status = await migrationStatus(pool);
    for (const m of status.applied) process.stdout.write(`applied  ${String(m.version).padStart(4, '0')}_${m.name}  ${m.applied_at.toISOString()}\n`);
    for (const f of status.pending) process.stdout.write(`pending  ${f}\n`);
  }
} catch (err) {
  logger.error('migration failed', { err });
  process.exitCode = 1;
} finally {
  await pool.end();
}
