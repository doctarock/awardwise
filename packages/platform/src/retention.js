/**
 * Retention limits (ADR-0033, ADR-0035). The periods live in the database
 * functions platform.apply_retention() (migration 0024) and
 * tenancy.apply_record_retention() (0027: closed organisations, and employee
 * and pay records past 7 years), so the application cannot change them; this
 * runs them from the worker, a batch at a time.
 */

export const RETENTION_TASK = 'platform.retention';
export const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;

const COUNTS = ['sessions', 'emailMessages', 'emailTokens', 'registrations', 'throttleCounters', 'jobs', 'outboxEvents', 'auditAddressesShortened'];

/**
 * Run sweeps until nothing is left or `maxBatches` is reached. Each batch is
 * its own transaction, so locks stay short.
 * @returns {Promise<{ skipped: boolean, more: boolean, batches: number } & Record<string, number>>}
 */
export async function applyRetention(pool, { batchSize = 5000, maxBatches = 20 } = {}) {
  const totals = Object.fromEntries(COUNTS.map((k) => [k, 0]));
  let batches = 0;
  let more = true;
  while (more && batches < maxBatches) {
    const { rows } = await pool.query('SELECT platform.apply_retention($1) AS r', [batchSize]);
    const r = rows[0].r;
    if (r.skipped) return { ...totals, skipped: true, more: true, batches };
    batches += 1;
    for (const k of COUNTS) totals[k] += r[k] ?? 0;
    more = r.more === true;
  }
  return { ...totals, skipped: false, more, batches };
}

const RECORD_COUNTS = ['organisations', 'employeeRecords', 'payRuns', 'syncRuns'];

/** The same, for organisations' records. A closed organisation is deleted whole, one per batch. */
export async function applyRecordRetention(pool, { batchSize = 500, maxBatches = 20 } = {}) {
  const totals = Object.fromEntries(RECORD_COUNTS.map((k) => [k, 0]));
  let batches = 0;
  let more = true;
  while (more && batches < maxBatches) {
    const { rows } = await pool.query('SELECT tenancy.apply_record_retention($1) AS r', [batchSize]);
    const r = rows[0].r;
    if (r.skipped) return { ...totals, skipped: true, more: true, batches };
    batches += 1;
    for (const k of RECORD_COUNTS) totals[k] += r[k] ?? 0;
    more = r.more === true;
  }
  return { ...totals, skipped: false, more, batches };
}

export function createRetentionModule() {
  return {
    jobHandlers: {},
    subscriptions: {},
    periodicTasks: [
      {
        name: RETENTION_TASK,
        intervalMs: RETENTION_INTERVAL_MS,
        async run({ pool, log }) {
          const result = await applyRetention(pool);
          const removed = COUNTS.reduce((n, k) => n + result[k], 0);
          if (result.skipped) log.info('retention sweep skipped: another worker is running one');
          else if (removed) log.info('retention applied', result);
          const records = await applyRecordRetention(pool);
          if (records.skipped) log.info('record retention skipped: another worker is running it');
          else if (RECORD_COUNTS.some((k) => records[k])) log.info('record retention applied', records);
        },
      },
    ],
  };
}
