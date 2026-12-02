/**
 * Worker module for investigations (ADR-0019).
 */
import { createInvestigationClient } from './client.js';
import { createFanOutHandler, createPollHandler, createRequestHandler, FAN_OUT_JOB, POLL_JOB, REQUEST_JOB } from './service.js';

export const INVESTIGATE_QUEUE = 'investigate';

/** @param {{ config: object, investigationClient?: object|null }} deps */
export function createInvestigationsModule({ config, investigationClient = createInvestigationClient(config) }) {
  return {
    jobHandlers: {
      [REQUEST_JOB]: createRequestHandler({ config, client: investigationClient }),
      [POLL_JOB]: createPollHandler({ config, client: investigationClient }),
      [FAN_OUT_JOB]: createFanOutHandler(),
    },
    // Own queue: slow local models never delay ingestion or email.
    jobQueues: { [REQUEST_JOB]: INVESTIGATE_QUEUE, [POLL_JOB]: INVESTIGATE_QUEUE, [FAN_OUT_JOB]: INVESTIGATE_QUEUE },
    subscriptions: {
      'kb.version_published': [FAN_OUT_JOB],
      'kb.version_auto_published': [FAN_OUT_JOB],
      'ingest.extraction_completed': [FAN_OUT_JOB],
      'classification.decided': [FAN_OUT_JOB],
    },
  };
}
