/**
 * Retention limits (ADR-0033). The periods live in the database function
 * platform.apply_retention() (migration 0024), so the application cannot
 * change them; this runs it from the worker, a batch at a time.
 */

export const RETENTION_TASK = 'platform.retention';
export const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;

const COUNTS = ['sessions', 'emailMessages', 'emailTokens', 'throttleCounters', 'jobs', 'outboxEvents', 'auditAddressesShortened'];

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
        },
      },
    ],
  };
}
