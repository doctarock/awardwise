/**
 * Worker module for personal records: removes the evidence files of a closed
 * account (ADR-0029). The rows are already gone; the job covers the whole
 * per-person folder, so files that no row refers to go too.
 */
import { withTransaction } from '#platform/db.js';
import { PermanentJobError } from '#platform/jobs.js';
import { isUuid } from '#platform/validation.js';
import { evidencePrefix } from './service.js';

export const DELETE_FILES_JOB = 'personal.delete_files';

export function createPersonalModule({ storage }) {
  return {
    jobHandlers: {
      [DELETE_FILES_JOB]: async ({ job, pool, log }) => {
        const userId = job.payload?.userId;
        if (!isUuid(userId)) throw new PermanentJobError('The job does not name an account.');
        // Run in the account's own context: the app role sees no one else's row.
        const status = await withTransaction(
          pool,
          async (c) => (await c.query('SELECT status FROM identity.users WHERE id = $1', [userId])).rows[0]?.status,
          { settings: { 'app.user_id': userId } },
        );
        if (status !== 'closed') throw new PermanentJobError('The account is not closed; its files were not touched.');
        await storage.deletePrefix(evidencePrefix(userId));
        log.info('files of a closed account deleted', { userId });
        return { deleted: true };
      },
    },
  };
}
