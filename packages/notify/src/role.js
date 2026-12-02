/**
 * The notification system actor (ADR-0013): a transaction run as the NOLOGIN
 * role awardwise_notify, which the app role may assume but does not inherit.
 */
import { withTransaction } from '#platform/db.js';

export function withNotifyRole(pool, fn) {
  return withTransaction(pool, async (client) => {
    await client.query('SET LOCAL ROLE awardwise_notify');
    return fn(client);
  });
}
