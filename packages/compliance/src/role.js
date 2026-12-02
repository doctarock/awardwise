/**
 * The compliance system actor (ADR-0020): reassessments after a rule change,
 * run as the NOLOGIN role awardwise_compliance, which the app role may assume
 * but does not inherit.
 */
import { withTransaction } from '#platform/db.js';

export function withComplianceRole(pool, fn) {
  return withTransaction(pool, async (client) => {
    await client.query('SET LOCAL ROLE awardwise_compliance');
    return fn(client);
  });
}
