/**
 * Rule sets in the database (kb.rule_sets, ADR-0017) and evaluation against
 * the knowledgebase. The lifecycle mirrors knowledgebase versions: the same
 * database guard enforces draft -> in_review -> published (by a different
 * publisher) -> superseded / withdrawn and immutability once published.
 */
import { AppError, ConflictError, NotFoundError, ValidationError } from '#platform/errors.js';
import { recordEvent } from '#platform/outbox.js';
import { getVersionContent } from '#knowledgebase/service.js';
import { DefinitionError, validateDefinition } from './definition.js';
import { evaluate, EvaluationError } from './evaluate.js';

/** The engine refused to calculate: the answer would require a guess. */
export class CalculationRefusedError extends AppError {
  constructor(err) {
    super('calculation_refused', err.message, { status: 422, details: { reason: err.code, problems: err.problems } });
  }
}

export function toRuleSetDto(r) {
  return {
    id: r.id, instrumentId: r.instrument_id, versionLabel: r.version_label, status: r.status,
    effectiveFrom: r.effective_from, effectiveTo: r.effective_to, definition: r.definition, definitionSha256: r.definition_sha256,
    changeSummary: r.change_summary, supersedesRuleSetId: r.supersedes_version_id, supersededByRuleSetId: r.superseded_by_version_id,
    createdBy: r.created_by, createdAt: r.created_at, submittedBy: r.submitted_by, submittedAt: r.submitted_at,
    publishedBy: r.published_by, publishedAt: r.published_at, supersededAt: r.superseded_at,
    withdrawnBy: r.withdrawn_by, withdrawnAt: r.withdrawn_at, withdrawnReason: r.withdrawn_reason, updatedAt: r.updated_at,
    // ADR-0023: generated base rules, published unreviewed.
    sourceVersionId: r.source_version_id ?? null, generation: r.generation ?? null,
    reviewStatus: r.review_status ?? 'reviewed', reviewedBy: r.reviewed_by ?? null, reviewedAt: r.reviewed_at ?? null, reviewNote: r.review_note ?? null,
  };
}

/** Review a generated rule set (ADR-0023): records the reviewer; the rules do not change. */
export async function reviewRuleSet(client, id, { note = null } = {}) {
  const r = await getRuleSet(client, id, { forUpdate: true });
  requireStatus(r, 'published', 'superseded');
  if (r.review_status !== 'unreviewed') throw new ConflictError('The rule set has already been reviewed.');
  return (await client.query("UPDATE kb.rule_sets SET review_status = 'reviewed', review_note = $2 WHERE id = $1 RETURNING *", [id, note])).rows[0];
}

/** 'reviewed' or 'unreviewed', read now (ADR-0023). */
export async function ruleSetReviewStatusOf(client, id) {
  if (!id) return null;
  return (await client.query('SELECT review_status FROM kb.rule_sets WHERE id = $1', [id])).rows[0]?.review_status ?? null;
}

function checkDefinition(definition) {
  try {
    return validateDefinition(definition);
  } catch (err) {
    if (err instanceof DefinitionError) throw new ValidationError('The rule definition is invalid.', err.problems.map((p) => ({ ...p, field: `definition.${p.field}` })));
    throw err;
  }
}

const requireStatus = (r, ...statuses) => {
  if (!r) throw new NotFoundError();
  if (!statuses.includes(r.status)) throw new ConflictError(`This action requires a rule set that is ${statuses.join(' or ')} (it is ${r.status}).`);
};

export async function listRuleSets(client, instrumentId) {
  return (await client.query('SELECT * FROM kb.rule_sets WHERE instrument_id = $1 ORDER BY effective_from DESC, created_at DESC', [instrumentId])).rows;
}

export async function getRuleSet(client, id, { forUpdate = false } = {}) {
  return (await client.query(`SELECT * FROM kb.rule_sets WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [id])).rows[0] ?? null;
}

export async function createRuleSet(client, instrumentId, input) {
  checkDefinition(input.definition);
  const { rows } = await client.query(
    `INSERT INTO kb.rule_sets (instrument_id, version_label, effective_from, effective_to, definition, change_summary)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING *`,
    [instrumentId, input.versionLabel, input.effectiveFrom, input.effectiveTo ?? null, JSON.stringify(input.definition), input.changeSummary ?? null],
  );
  return rows[0];
}

export async function updateDraftRuleSet(client, id, changes) {
  const current = await getRuleSet(client, id, { forUpdate: true });
  requireStatus(current, 'draft');
  if (changes.definition !== undefined) checkDefinition(changes.definition);
  const cols = { versionLabel: 'version_label', effectiveFrom: 'effective_from', effectiveTo: 'effective_to', changeSummary: 'change_summary', definition: 'definition' };
  const sets = [];
  const values = [id];
  for (const [k, col] of Object.entries(cols)) {
    if (changes[k] === undefined) continue;
    values.push(k === 'definition' ? JSON.stringify(changes[k]) : changes[k]);
    sets.push(`${col} = $${values.length}${k === 'definition' ? '::jsonb' : ''}`);
  }
  if (sets.length === 0) return current;
  return (await client.query(`UPDATE kb.rule_sets SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, values)).rows[0];
}

export async function submitRuleSet(client, id) {
  const r = await getRuleSet(client, id, { forUpdate: true });
  requireStatus(r, 'draft');
  checkDefinition(r.definition);
  return (await client.query("UPDATE kb.rule_sets SET status = 'in_review' WHERE id = $1 RETURNING *", [id])).rows[0];
}

export async function returnRuleSetToDraft(client, id) {
  const r = await getRuleSet(client, id, { forUpdate: true });
  requireStatus(r, 'in_review');
  return (await client.query("UPDATE kb.rule_sets SET status = 'draft' WHERE id = $1 RETURNING *", [id])).rows[0];
}

/** Publish; the published rule set in effect on its start date is superseded (end date set). */
export async function publishRuleSet(client, id) {
  const r = await getRuleSet(client, id);
  if (!r) throw new NotFoundError();
  await client.query('SELECT id FROM kb.instruments WHERE id = $1 FOR UPDATE', [r.instrument_id]);
  const locked = await getRuleSet(client, id, { forUpdate: true });
  requireStatus(locked, 'in_review');
  checkDefinition(locked.definition);
  const previous = (await client.query(
    `SELECT * FROM kb.rule_sets WHERE instrument_id = $1 AND status = 'published'
        AND effective_from <= $2 AND (effective_to IS NULL OR effective_to > $2) FOR UPDATE`,
    [locked.instrument_id, locked.effective_from],
  )).rows[0];
  let replaced = null;
  if (previous && previous.generation && previous.effective_from === locked.effective_from) {
    // People's rules replace generated base rules for the same start (ADR-0023).
    await client.query("UPDATE kb.rule_sets SET status = 'withdrawn', withdrawn_reason = 'Replaced by rules written by people.' WHERE id = $1", [previous.id]);
    replaced = previous.id;
  } else if (previous) {
    if (previous.effective_from === locked.effective_from) throw new ConflictError('A published rule set already takes effect on this date. Withdraw it first, or choose a different date.');
    if (previous.effective_to !== null) throw new ConflictError('The rule set in effect on this date already has a fixed end date; the new one would overlap it.');
    await client.query(
      "UPDATE kb.rule_sets SET status = 'superseded', effective_to = $2, superseded_at = now(), superseded_by_version_id = $3 WHERE id = $1",
      [previous.id, locked.effective_from, locked.id],
    );
  }
  const published = (await client.query(
    "UPDATE kb.rule_sets SET status = 'published', supersedes_version_id = $2 WHERE id = $1 RETURNING *",
    [locked.id, replaced ? null : previous?.id ?? null],
  )).rows[0];
  // Reassessment (ADR-0020) and other subscribers learn of the change.
  await recordEvent(client, {
    aggregateType: 'kb_rule_set', aggregateId: published.id, eventType: 'kb.rule_set_published',
    payload: { ruleSetId: published.id, instrumentId: published.instrument_id, effectiveFrom: published.effective_from },
  });
  return { ruleSet: published, superseded: replaced ? null : previous?.id ?? null, replaced };
}

export async function withdrawRuleSet(client, id, reason) {
  const r = await getRuleSet(client, id, { forUpdate: true });
  requireStatus(r, 'draft', 'in_review', 'published', 'superseded');
  return (await client.query("UPDATE kb.rule_sets SET status = 'withdrawn', withdrawn_reason = $2 WHERE id = $1 RETURNING *", [id, reason])).rows[0];
}

/**
 * Evaluate shifts for an instrument. The knowledgebase version and the rule
 * set are those in effect on the first shift's date (as known now), or the
 * given rule set (e.g. a draft under review). Every shift must fall within
 * both; a period that spans a change must be split by the caller.
 */
export async function evaluateShifts(client, instrumentId, input, { ruleSetId } = {}) {
  const dates = Array.isArray(input?.shifts) ? input.shifts.map((s) => String(s?.start ?? '').slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort() : [];
  if (dates.length === 0) throw new ValidationError('The request is invalid.', [{ field: 'input.shifts', message: 'must contain at least one shift with a start' }]);
  const first = dates[0];
  const version = (await client.query('SELECT * FROM kb.version_as_at($1, $2)', [instrumentId, first])).rows[0];
  if (!version) throw new CalculationRefusedError(new EvaluationError('version_not_in_effect', `No published knowledgebase version of this instrument is in effect on ${first}.`));
  let ruleSet;
  if (ruleSetId) {
    ruleSet = await getRuleSet(client, ruleSetId);
    if (!ruleSet || ruleSet.instrument_id !== instrumentId) throw new NotFoundError();
    if (ruleSet.status === 'withdrawn') throw new ConflictError('The rule set has been withdrawn.');
  } else {
    ruleSet = (await client.query('SELECT * FROM kb.rule_set_as_at($1, $2)', [instrumentId, first])).rows[0];
    if (!ruleSet) throw new CalculationRefusedError(new EvaluationError('rule_set_not_in_effect', `No published rule set of this instrument is in effect on ${first}.`));
  }
  const content = await getVersionContent(client, version.id);
  try {
    return evaluate({
      definition: ruleSet.definition,
      ruleSet: { id: ruleSet.id, label: ruleSet.version_label, effectiveFrom: ruleSet.effective_from, effectiveTo: ruleSet.effective_to },
      version: { id: version.id, label: version.version_label, effectiveFrom: version.effective_from, effectiveTo: version.effective_to },
      content: {
        clauses: content.clauses.map(({ clause_key, heading }) => ({ clause_key, heading })),
        classifications: content.classifications.map(({ classification_key, title }) => ({ classification_key, title })),
        payComponents: content.payComponents.map((pc) => ({
          component_key: pc.component_key, kind: pc.kind, classification_key: pc.classification_key, rate_basis: pc.rate_basis,
          amount: pc.amount, percentage: pc.percentage, effective_from: pc.effective_from, effective_to: pc.effective_to,
          clause_key: pc.clause_key, conditions_text: pc.conditions_text,
        })),
      },
      input,
    });
  } catch (err) {
    if (err instanceof EvaluationError) throw new CalculationRefusedError(err);
    throw err;
  }
}
