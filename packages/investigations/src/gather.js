/**
 * What the case compilers need, read as the investigation system actor
 * (awardwise_investigate: read-only access to employments, classification
 * decisions, published knowledgebase material and validated draft
 * extractions; ADR-0019). Every function takes a client already in that role.
 */
import { generateCandidates } from '#classification/candidates.js';

const one = async (c, sql, params) => (await c.query(sql, params)).rows[0] ?? null;

/** The employment's latest confirmed classification: decision, request and instrument. */
export async function confirmedClassification(c, organisationId, employmentId) {
  return one(c,
    `SELECT d.id AS decision_id, d.classification_key, d.effective_from, d.decided_at, d.snapshot,
            r.id AS request_id, r.instrument_id, r.facts, r.rule_set_id,
            i.code AS instrument_code, i.title AS instrument_title,
            e.start_date AS employment_start
       FROM classification.decisions d
       JOIN classification.requests r ON r.organisation_id = d.organisation_id AND r.id = d.request_id
       JOIN kb.instruments i ON i.id = r.instrument_id
       JOIN workforce.employments e ON e.organisation_id = r.organisation_id AND e.id = r.employment_id
      WHERE d.organisation_id = $1 AND r.employment_id = $2 AND d.outcome = 'confirmed'
      ORDER BY d.decided_at DESC, d.id DESC LIMIT 1`,
    [organisationId, employmentId]);
}

async function versionContent(c, versionId) {
  const q = async (sql) => (await c.query(sql, [versionId])).rows;
  const [clauses, classifications, payComponents] = await Promise.all([
    q('SELECT clause_key FROM kb.clauses WHERE instrument_version_id = $1 ORDER BY ordinal'),
    q('SELECT classification_key, title, level_ordinal FROM kb.classifications WHERE instrument_version_id = $1 ORDER BY classification_key'),
    q(`SELECT component_key, kind, classification_key, rate_basis, amount, percentage, effective_from
         FROM kb.pay_components WHERE instrument_version_id = $1 ORDER BY component_key, effective_from NULLS FIRST`),
  ]);
  return { clauses, classifications, payComponents };
}

const isoDate = (d) => (typeof d === 'string' ? d : d.toISOString()).slice(0, 10);
const isoTime = (d) => (typeof d === 'string' ? new Date(d) : d).toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * The version in effect on `asAt`, and every newer published version or
 * validated draft extraction of the instrument (the observations). Null when
 * there is nothing newer.
 */
export async function awardChangeData(c, instrumentId, asAt) {
  const current = await one(c, 'SELECT * FROM kb.version_as_at($1, $2)', [instrumentId, asAt]);
  if (!current) return null;
  const published = (await c.query(
    `SELECT id, version_label, effective_from, published_at, provenance FROM kb.instrument_versions
      WHERE instrument_id = $1 AND status IN ('published', 'superseded') AND effective_from > $2
      ORDER BY effective_from, published_at`, [instrumentId, current.effective_from])).rows;
  const drafts = (await c.query(
    `SELECT id, effective_from, completed_at, output FROM ingest.extractions
      WHERE instrument_id = $1 AND status IN ('ready', 'proposed', 'auto_published') AND effective_from > $2
      ORDER BY effective_from, completed_at, id`, [instrumentId, current.effective_from])).rows;
  if (published.length === 0 && drafts.length === 0) return null;

  const observations = [];
  const lastDraftFor = new Map(); // effective_from -> extraction id
  for (const d of drafts) {
    const eff = isoDate(d.effective_from);
    const previous = lastDraftFor.get(eff);
    observations.push({
      type: 'draft_extraction', id: d.id, label: d.output.version?.label ?? `extraction ${d.id.slice(0, 8)}`, effectiveFrom: eff,
      observedAt: isoTime(d.completed_at), content: { classifications: d.output.content.classifications, payComponents: d.output.content.payComponents },
      supersedes: previous ? [`ex:${previous}`] : [],
    });
    lastDraftFor.set(eff, d.id);
  }
  for (const v of published) {
    const fromExtraction = v.provenance?.extraction?.id;
    observations.push({
      type: 'published_version', id: v.id, label: v.version_label, effectiveFrom: isoDate(v.effective_from),
      observedAt: isoTime(v.published_at), content: await versionContent(c, v.id),
      supersedes: fromExtraction ? [`ex:${fromExtraction}`] : [],
    });
  }
  const target = observations.map((o) => o.effectiveFrom).sort().at(-1);
  return {
    current: { version: { id: current.id, label: current.version_label, effectiveFrom: isoDate(current.effective_from) }, content: await versionContent(c, current.id) },
    observations: observations.filter((o) => o.effectiveFrom === target),
    target,
  };
}

/** The progression inputs: the published version and rule set in effect, and an assessor over them. */
export async function progressionData(c, instrumentId, asAt) {
  const version = await one(c, 'SELECT * FROM kb.version_as_at($1, $2)', [instrumentId, asAt]);
  const ruleSet = await one(c, 'SELECT * FROM kb.rule_set_as_at($1, $2)', [instrumentId, asAt]);
  if (!version || !ruleSet?.definition?.classification) return null;
  const content = await versionContent(c, version.id);
  const criteria = ruleSet.definition.classification;
  return {
    criteria,
    assess: (facts) => generateCandidates({
      criteria, facts, content,
      version: { id: version.id, label: version.version_label }, ruleSet: { id: ruleSet.id, label: ruleSet.version_label },
    }),
  };
}

/** Employments whose latest confirmed classification is under the instrument (all organisations). */
export async function employmentsOnInstrument(c, instrumentId) {
  return (await c.query(
    `SELECT DISTINCT ON (r.organisation_id, r.employment_id) r.organisation_id, r.employment_id, r.instrument_id
       FROM classification.decisions d
       JOIN classification.requests r ON r.organisation_id = d.organisation_id AND r.id = d.request_id
      WHERE d.outcome = 'confirmed'
      ORDER BY r.organisation_id, r.employment_id, d.decided_at DESC`,
    [])).rows.filter((r) => r.instrument_id === instrumentId);
}
