/**
 * Base rule sets for newly published versions (ADR-0023).
 *
 * When a knowledgebase version is published (by people, under a policy or
 * unreviewed), the worker generates a base rule set from the version's own
 * data and offers it to kb.publish_generated_rule_set(), which re-checks every
 * reference itself and publishes it unreviewed, unless people's rules cover
 * the version. Runs as the ingest role, which reads only published content.
 */
import { PermanentJobError } from '#platform/jobs.js';
import { getVersionContent } from '#knowledgebase/service.js';
import { generateBaseRules } from '#rules/generate.js';
import { withIngestRole } from './runner.js';

export const GENERATE_BASE_RULES_JOB = 'ingest.generate_base_rules';
export const RULES_QUEUE = 'rules';

/** Generate and offer the base rule set for one published version. Returns the database's decision. */
export async function generateForVersion(pool, versionId, log) {
  return withIngestRole(pool, async (c) => {
    const version = (await c.query("SELECT id, version_label, status FROM kb.instrument_versions WHERE id = $1 AND status = 'published'", [versionId])).rows[0];
    if (!version) return { outcome: 'not_applicable', reason: 'The version is not published (or no longer the published one).' };
    const generated = generateBaseRules({ version: { id: version.id, label: version.version_label }, content: await getVersionContent(c, version.id) });
    const record = { generator: generated.generator, assumptions: generated.assumptions, gaps: generated.gaps, summary: generated.summary };
    const decision = (await c.query('SELECT kb.publish_generated_rule_set($1, $2::jsonb, $3::jsonb) AS d',
      [version.id, JSON.stringify(generated.definition), JSON.stringify(record)])).rows[0].d;
    log?.info('base rules offered', { versionId, outcome: decision.outcome, ...generated.summary });
    return { ...decision, summary: generated.summary };
  });
}

export function createGenerateBaseRulesHandler() {
  return async ({ job, pool, log }) => {
    const versionId = job.payload?.aggregateId ?? job.payload?.versionId;
    if (!versionId) throw new PermanentJobError('The job has no version.');
    return generateForVersion(pool, versionId, log);
  };
}
