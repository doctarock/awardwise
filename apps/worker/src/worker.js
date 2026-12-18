/**
 * Worker process entry point.
 */
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { ConfigError, loadConfig } from '#platform/config.js';
import { createPoolFromConfig } from '#platform/db.js';
import { readFile } from 'node:fs/promises';
import { createLogger } from '#platform/logger.js';
import { createStorage } from '#platform/storage.js';
import { createWorker } from '#platform/worker-runtime.js';
import { createErrorReporter } from '#platform/monitoring.js';
import { buildRegistry, defaultModules } from './registry.js';

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(err.message + '\n');
      process.exit(78);
    }
    throw err;
  }

  const workerId = config.WORKER_ID ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  const logger = createLogger({ level: config.LOG_LEVEL, base: { service: 'worker', workerId } });
  const pool = createPoolFromConfig(config, logger, 'awardwise-worker');
  const pkg = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'));
  const storage = createStorage(config);
  const errorReporter = createErrorReporter({ pool, logger, service: 'worker', version: pkg.version });
  const { handlers, subscriptions, periodicTasks } = buildRegistry(defaultModules({ config, storage, version: pkg.version }));

  const worker = createWorker({
    pool,
    logger,
    handlers,
    subscriptions,
    periodicTasks,
    workerId,
    queues: config.WORKER_QUEUES,
    concurrency: config.WORKER_CONCURRENCY,
    pollIntervalMs: config.WORKER_POLL_INTERVAL_MS,
    lockTimeoutMs: config.WORKER_LOCK_TIMEOUT_MS,
    errorReporter,
    heartbeat: { version: pkg.version },
  });
  worker.start();

  let stopping = false;
  async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    logger.info('shutting down', { signal });
    await worker.stop(config.SHUTDOWN_TIMEOUT_MS);
    await pool.end();
    process.exit(0);
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    logger.fatal('unhandled promise rejection', { err: reason });
    errorReporter.report({ kind: 'process', location: 'unhandledRejection', err: reason });
    shutdown('unhandledRejection');
  });
  process.on('uncaughtException', (err) => {
    logger.fatal('uncaught exception', { err });
    errorReporter.report({ kind: 'process', location: 'uncaughtException', err });
    shutdown('uncaughtException');
  });
}

main().catch((err) => {
  process.stderr.write(`Fatal startup error: ${err?.stack ?? err}\n`);
  process.exit(1);
});
