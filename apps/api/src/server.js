/**
 * API process entry point.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { ConfigError, loadConfig } from '#platform/config.js';
import { createPoolFromConfig } from '#platform/db.js';
import { createLogger } from '#platform/logger.js';
import { loadMigrations } from '#platform/migrations.js';
import { createApp } from './app.js';

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(err.message + '\n');
      process.exit(78); // EX_CONFIG
    }
    throw err;
  }

  const pkg = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'));
  const logger = createLogger({ level: config.LOG_LEVEL, base: { service: 'api', version: pkg.version } });
  const pool = createPoolFromConfig(config, logger, 'awardwise-api');
  const migrations = await loadMigrations();
  const expectedSchemaVersion = migrations.at(-1)?.version ?? 0;

  const app = await createApp({ config, logger, pool, expectedSchemaVersion, version: pkg.version });
  const server = createServer(app.handler);
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 5_000;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.PORT, config.HOST, resolve);
  });
  const address = server.address();
  logger.info('api listening', { host: config.HOST, port: typeof address === 'object' ? address?.port : config.PORT });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutting down', { signal });
    const force = setTimeout(() => {
      logger.error('shutdown timed out; forcing exit');
      process.exit(1);
    }, config.SHUTDOWN_TIMEOUT_MS);
    force.unref();
    server.close();
    server.closeIdleConnections();
    await new Promise((r) => server.once('close', r));
    await app.close();
    await pool.end();
    logger.info('shutdown complete');
    process.exit(0);
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    logger.fatal('unhandled promise rejection', { err: reason });
    app.errorReporter?.report({ kind: 'process', location: 'unhandledRejection', err: reason });
    shutdown('unhandledRejection');
  });
  process.on('uncaughtException', (err) => {
    logger.fatal('uncaught exception', { err });
    app.errorReporter?.report({ kind: 'process', location: 'uncaughtException', err });
    shutdown('uncaughtException');
  });
}

main().catch((err) => {
  process.stderr.write(`Fatal startup error: ${err?.stack ?? err}\n`);
  process.exit(1);
});
