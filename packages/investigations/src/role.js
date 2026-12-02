/**
 * The investigation system actor (ADR-0019): a transaction run as the NOLOGIN
 * role awardwise_investigate, which the app role may assume but does not inherit.
 */
import { withTransaction } from '#platform/db.js';

export function withInvestigateRole(pool, fn) {
  return withTransaction(pool, async (client) => {
    await client.query('SET LOCAL ROLE awardwise_investigate');
    return fn(client);
  });
}
