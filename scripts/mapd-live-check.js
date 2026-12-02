/**
 * Live check of the FWC MAPD connector, run by an operator (never in CI).
 *
 *   node --env-file=.env scripts/mapd-live-check.js [feed-key] [request-url] [connector] [parser]
 *
 * Defaults: feed `fwc-mapd-awards`, request https://api.fwc.gov.au/api/v1/awards,
 * connector `fwc_mapd`, no parser. For a whole award (ADR-0015):
 *   node --env-file=.env scripts/mapd-live-check.js fwc-mapd-award-ma000001 \
 *     https://api.fwc.gov.au/api/v1/awards/MA000001 fwc_mapd_award fwc_mapd_award
 * Requests are paced by MAPD_REQUEST_INTERVAL_MS. With a parser, the running
 * worker extracts the detected change into a draft for review (ADR-0011).
 *
 * Creates (once) the `fwc-mapd` source and a DISABLED feed, so nothing is
 * scheduled until someone enables it, then runs one check through the same
 * handler the worker uses. The job is queued on `operator`, a queue no worker
 * claims. Prints a summary only: never the key, never record contents.
 *
 * Needs MIGRATION_DATABASE_URL (to create the source and feed), DATABASE_URL,
 * and FWC_MAPD_SUBSCRIPTION_KEY.
 */
import { readFile } from 'node:fs/promises';
import { ConfigError, loadConfig } from '#platform/config.js';
import { createPool, createPoolFromConfig } from '#platform/db.js';
import { claimJobs, completeJob, enqueueJob, failJob } from '#platform/jobs.js';
import { createLogger } from '#platform/logger.js';
import { createStorage } from '#platform/storage.js';
import { createIngestModule } from '#ingest/module.js';
import { CHECK_FEED_JOB } from '#ingest/runner.js';

const [feedKey = 'fwc-mapd-awards', target = 'https://api.fwc.gov.au/api/v1/awards', connector = 'fwc_mapd', parser = null] = process.argv.slice(2);
const QUEUE = 'operator';
const WORKER = 'operator:mapd-live-check';

let config;
try {
  config = loadConfig(process.env, { require: ['MIGRATION_DATABASE_URL', 'DATABASE_URL', 'FWC_MAPD_SUBSCRIPTION_KEY'] });
} catch (err) {
  if (err instanceof ConfigError) {
    process.stderr.write(`${err.message}\n`);
    process.exit(78);
  }
  throw err;
}

const logger = createLogger({ level: 'warn', base: { service: 'mapd-live-check' } });
const owner = createPool({ connectionString: config.MIGRATION_DATABASE_URL, ssl: config.DATABASE_SSL }, logger);
const app = createPoolFromConfig(config, logger, 'awardwise-operator');

try {
  const source = (await owner.query(
    `INSERT INTO kb.sources (key, name, authority, kind, base_url, licence, terms_url, terms_reviewed_on, attribution, notes)
     VALUES ('fwc-mapd', 'FWC Modern Awards Pay Database API', 'Fair Work Commission', 'api', 'https://api.fwc.gov.au',
             'CC BY 4.0, except that any express term of the FWC API terms of use prevails (terms cl. 2).',
             'https://developer.fwc.gov.au/terms-of-use', '2026-11-24',
             'Source: Fair Work Commission, Modern Awards Pay Database.',
             'The modern award prevails over the data (terms cl. 5.1). Re-supply carries an indemnity (cl. 6): legal review pending.')
     ON CONFLICT (key) DO UPDATE SET key = EXCLUDED.key
     RETURNING id`,
  )).rows[0];
  const feed = (await owner.query(
    `INSERT INTO ingest.feeds (key, name, source_id, connector, target_url, enabled, parser)
     VALUES ($1, $2, $3, $5, $4, false, $6)
     ON CONFLICT (key) DO UPDATE SET key = EXCLUDED.key
     RETURNING *`,
    [feedKey, `FWC MAPD: ${new URL(target).pathname}`.slice(0, 200), source.id, target, connector, parser],
  )).rows[0];
  if (feed.target_url !== target || feed.connector !== connector) {
    throw new Error(`Feed ${feedKey} already exists with a different URL or connector (${feed.connector} ${feed.target_url}).`);
  }

  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const handler = createIngestModule({ config, storage: createStorage(config), version: pkg.version }).jobHandlers[CHECK_FEED_JOB];

  await enqueueJob(app, { queue: QUEUE, type: CHECK_FEED_JOB, payload: { feedId: feed.id, trigger: 'manual' }, maxAttempts: 1 });
  const [job] = await claimJobs(app, { workerId: WORKER, queues: [QUEUE] });
  let result;
  try {
    result = await handler({ job, pool: app, log: logger, signal: AbortSignal.timeout(300_000) });
    await completeJob(app, job, WORKER, result);
  } catch (err) {
    await failJob(app, job, WORKER, err);
    throw err;
  }

  const run = (await owner.query('SELECT * FROM ingest.runs WHERE job_id = $1', [job.id])).rows[0];
  const pages = (await owner.query(
    'SELECT requested_url, http_status, media_type, byte_size, sha256, outcome, duration_ms FROM ingest.retrievals WHERE run_id = $1 ORDER BY id',
    [run.id],
  )).rows;
  const doc = run.document_id
    ? (await owner.query('SELECT id, sha256, byte_size, media_type FROM kb.source_documents WHERE id = $1', [run.document_id])).rows[0]
    : null;
  process.stdout.write(`${JSON.stringify({ feed: feedKey, outcome: result.outcome, document: doc, requests: pages }, null, 2)}\n`);
} catch (err) {
  process.stderr.write(`Live check failed: ${err.message}\n`);
  process.exitCode = 1;
} finally {
  await app.end();
  await owner.end();
}
