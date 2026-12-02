/**
 * PostgreSQL access.
 *
 * - One pg.Pool per process.
 * - NUMERIC values are returned as strings (the pg default). Never install a
 *   type parser that converts NUMERIC to a JS number: monetary values must stay
 *   decimal-exact. A regression test guards this.
 * - `withTransaction` can set transaction-local settings (`SET LOCAL`
 *   semantics via set_config(..., true)). This is the mechanism through which
 *   the request's identity and tenant context reach Row Level Security
 *   policies (see docs/security/tenant-isolation.md). Because the settings are
 *   transaction-local, they cannot leak to the next user of a pooled
 *   connection.
 */
import pg from 'pg';
import { AppError, ConflictError, ForbiddenError, ValidationError } from './errors.js';

const SETTING_NAME = /^app\.[a-z][a-z0-9_]{0,62}$/;

// DATE (OID 1082) is returned as the literal 'YYYY-MM-DD' string. The pg
// default builds a JS Date at local midnight, which shifts dates across
// timezones — unacceptable for legal effective dates and employment dates.
pg.types.setTypeParser(1082, (value) => value);

/** Build pg SSL options from the DATABASE_SSL mode. */
export function sslOptions(mode) {
  switch (mode) {
    case 'disable':
      return false;
    case 'require':
      // Encrypted, but without certificate verification. Prefer verify-full.
      return { rejectUnauthorized: false };
    case 'verify-full':
      return { rejectUnauthorized: true };
    default:
      throw new Error(`Unknown DATABASE_SSL mode: ${mode}`);
  }
}

/**
 * @param {{ connectionString: string, ssl?: string, max?: number,
 *           statementTimeoutMs?: number, applicationName?: string }} opts
 * @param {ReturnType<import('./logger.js').createLogger>} [logger]
 */
export function createPool(opts, logger) {
  const pool = new pg.Pool({
    connectionString: opts.connectionString,
    ssl: sslOptions(opts.ssl ?? 'disable'),
    max: opts.max ?? 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: opts.statementTimeoutMs ?? 30_000,
    application_name: opts.applicationName ?? 'awardwise',
  });
  pool.on('error', (err) => {
    // Errors on idle clients (e.g. server restarts). Never log the connection string.
    logger?.error('database pool error', { err: { name: err.name, message: err.message, code: err.code } });
  });
  return pool;
}

/** Pool from validated application config. */
export function createPoolFromConfig(config, logger, applicationName) {
  return createPool(
    {
      connectionString: config.DATABASE_URL,
      ssl: config.DATABASE_SSL,
      max: config.DATABASE_POOL_MAX,
      statementTimeoutMs: config.DATABASE_STATEMENT_TIMEOUT_MS,
      applicationName,
    },
    logger,
  );
}

/**
 * Run `fn(client)` inside a transaction. Commits on success, rolls back on error.
 *
 * @template T
 * @param {import('pg').Pool} pool
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @param {{ settings?: Record<string, string|null|undefined>, readOnly?: boolean }} [options]
 *   settings: transaction-local `app.*` settings, e.g. { 'app.user_id': '…' }
 * @returns {Promise<T>}
 */
export async function withTransaction(pool, fn, options = {}) {
  const settings = Object.entries(options.settings ?? {});
  for (const [name] of settings) {
    if (!SETTING_NAME.test(name)) throw new Error(`Invalid transaction setting name: ${name}`);
  }
  const client = await pool.connect();
  let released = false;
  try {
    await client.query(options.readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
    for (const [name, value] of settings) {
      await client.query('SELECT set_config($1, $2, true)', [name, value == null ? '' : String(value)]);
    }
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      // The connection is in an unknown state; destroy it rather than return it to the pool.
      client.release(rollbackErr);
      released = true;
    }
    throw err;
  } finally {
    if (!released) client.release();
  }
}

/**
 * Translate well-known PostgreSQL errors raised by constraint checks into
 * client errors. Messages are generic: constraint names and values are not
 * exposed. Anything else is returned unchanged (and becomes a 500).
 */
export function mapDatabaseError(err) {
  if (!err || typeof err.code !== 'string' || err instanceof AppError) return err;
  switch (err.code) {
    case '23505':
      return new ConflictError('A record with these details already exists.');
    case '23P01':
      return new ConflictError('The effective dates overlap an existing published version.');
    case '55000':
      // Raised by AwardWise lifecycle guards; the messages are ours and safe to show.
      return new ConflictError(err.message);
    case '23503':
      return new ValidationError('The request references a record that does not exist.');
    case '23514':
    case '23502':
    case '22001':
    case '22007':
    case '22008':
    case '22P02':
      return new ValidationError('The request contains an invalid value.');
    case '42501':
      // Row Level Security or privilege violation: the caller cannot act on this record.
      return new ForbiddenError();
    default:
      return err;
  }
}

/** Lightweight connectivity probe with its own timeout. */
export async function checkDatabase(pool, timeoutMs = 2000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('database check timed out')), timeoutMs);
  });
  try {
    await Promise.race([pool.query('SELECT 1'), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
