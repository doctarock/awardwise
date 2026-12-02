/**
 * Worker module for source ingestion: retrieval, extraction and the feed scheduler.
 */
import { CHANGE_DETECTED_EVENT, CHECK_FEED_JOB, createCheckFeedHandler, scheduleDueFeeds } from './runner.js';
import { createExtractChangeHandler, createExtractHandler, EXTRACT_CHANGE_JOB, EXTRACT_JOB } from './extraction.js';
import { createGenerateBaseRulesHandler, GENERATE_BASE_RULES_JOB, RULES_QUEUE } from './base-rules.js';

/**
 * @param {{ config: object, storage: object, version?: string, fetchImpl?: typeof fetch }} deps
 */
export function createIngestModule({ config, storage, version = '0.0.0', fetchImpl }) {
  const userAgent = `AwardWise-Ingest/${version} (+${new URL(config.PUBLIC_BASE_URL).origin})`;
  return {
    jobHandlers: {
      [CHECK_FEED_JOB]: createCheckFeedHandler({ config, storage, fetchImpl, userAgent }),
      [EXTRACT_JOB]: createExtractHandler({ config, storage }),
      [EXTRACT_CHANGE_JOB]: createExtractChangeHandler({ config, storage }),
      [GENERATE_BASE_RULES_JOB]: createGenerateBaseRulesHandler(),
    },
    jobQueues: { [GENERATE_BASE_RULES_JOB]: RULES_QUEUE },
    subscriptions: {
      [CHANGE_DETECTED_EVENT]: [EXTRACT_CHANGE_JOB],
      // Every newly published version gets a generated base rule set, unless people's rules cover it (ADR-0023).
      'kb.version_published': [GENERATE_BASE_RULES_JOB],
      'kb.version_auto_published': [GENERATE_BASE_RULES_JOB],
    },
    periodicTasks: [
      {
        name: 'ingest.schedule_due_feeds',
        intervalMs: config.INGEST_SCHEDULER_INTERVAL_MS,
        run: async ({ pool, log }) => {
          const enqueued = await scheduleDueFeeds(pool);
          if (enqueued) log.info('scheduled feed checks', { count: enqueued });
        },
      },
    ],
  };
}
