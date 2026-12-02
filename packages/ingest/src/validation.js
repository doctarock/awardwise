/**
 * Validation of extracted content (Milestone 005). Pure functions: the
 * caller loads the context (source, instrument, published versions) and
 * this module decides.
 *
 * Every finding is an issue { code, severity, message, field? }:
 *   error       the extraction cannot be used (status failed)
 *   quarantine  plausible but unusual; a staff member must release it with a note
 *   warning     shown to reviewers; does not block
 *
 * These checks are review triggers, not legal rules. A rate decrease or a
 * large increase can be perfectly lawful; it is simply unusual enough that a
 * person should look before the content goes any further. Nothing here
 * publishes anything.
 */
import { createHash } from 'node:crypto';
import { assessVersion, normaliseContent } from '#knowledgebase/content.js';
import { compareContent } from '#knowledgebase/compare.js';
import { ValidationError } from '#platform/errors.js';
import { canonicalJson } from './change-summary.js';
import { canonicalDecimal, compareDecimal, difference, exceedsPercent, percentChange } from './decimal.js';

export const MAX_ISSUES = 500;
export const MAX_RATE_CHANGES = 1000;
export const SEVERITY_ORDER = { error: 0, quarantine: 1, warning: 2 };

const issue = (code, severity, message, field) => ({ code, severity, message, ...(field ? { field } : {}) });

/** SHA-256 of the canonical JSON form of an output, so equal outputs hash equally. */
export function outputHash(output) {
  return createHash('sha256').update(canonicalJson(output)).digest('hex');
}

/**
 * Turn a ParsedDocument into the stored output, validating the content with
 * the same rules as a staff import. Throws ValidationError (with details)
 * when the content is structurally invalid.
 */
export function buildOutput(parsed) {
  return {
    declaredSynthetic: parsed.declaredSynthetic,
    instrument: parsed.instrument,
    version: parsed.version,
    content: normaliseContent(parsed.content),
  };
}

/** Issues for content that failed normaliseContent. */
export function contentIssues(err) {
  if (!(err instanceof ValidationError)) throw err;
  const details = Array.isArray(err.details) && err.details.length ? err.details : [{ field: null, message: err.message }];
  return details.map((d) => issue('content_invalid', 'error', d.message, d.field ? `content.${d.field}` : undefined));
}

/** The clause hash the database computes (kb.set_clause_hash), so stored and extracted clauses compare equal. */
function clauseHash(c) {
  return createHash('sha256').update(`${c.heading ?? ''}\n${c.body ?? ''}`, 'utf8').digest('hex');
}

/** Content in a form where database rows and extracted rows compare field by field. */
export function comparableContent(content) {
  return {
    clauses: content.clauses.map((c) => ({ ...c, content_hash: clauseHash(c) })),
    definitions: content.definitions,
    crossReferences: content.crossReferences,
    classifications: content.classifications,
    payComponents: content.payComponents.map((p) => ({
      ...p, amount: canonicalDecimal(p.amount), percentage: canonicalDecimal(p.percentage),
    })),
  };
}

const componentKey = (p) => `${p.component_key}@${p.effective_from ?? ''}`;
const rateOf = (p) => p.amount ?? p.percentage;
const crossRefKey = (x) => canonicalJson([x.from_clause_key, x.to_clause_key ?? null, x.to_instrument_id ?? null, x.reference_text]);
const sameMultiset = (a, b) => {
  const s = (rows) => rows.map(crossRefKey).sort();
  return canonicalJson(s(a)) === canonicalJson(s(b));
};

/**
 * Classify the difference between the published content and the extraction:
 *   identical   nothing changed
 *   rate_only   only amounts/percentages of existing pay components changed
 *   structural  anything else
 */
export function classifyChange(diff, crossReferencesEqual) {
  const sections = ['clauses', 'definitions', 'classifications', 'payComponents'];
  const moved = (s) => diff[s].added.length + diff[s].removed.length + diff[s].changed.length;
  if (crossReferencesEqual && sections.every((s) => moved(s) === 0)) return 'identical';
  const rateFieldsOnly = diff.payComponents.changed.every((c) => Object.keys(c.changes).every((f) => f === 'amount' || f === 'percentage'));
  const othersStill = sections.filter((s) => s !== 'payComponents').every((s) => moved(s) === 0);
  if (crossReferencesEqual && othersStill && rateFieldsOnly && diff.payComponents.added.length === 0 && diff.payComponents.removed.length === 0) {
    return 'rate_only';
  }
  return 'structural';
}

/**
 * Assess an extraction.
 *
 * @param {{
 *   output: ReturnType<typeof buildOutput>,
 *   source: { is_synthetic: boolean },
 *   allowSynthetic: boolean,
 *   instrument: { id: string, status: string } | null,
 *   previous: { version: { id: string, version_label: string, effective_from: string }, content: object } | null,
 *   latestPublished: { id: string, version_label: string, effective_from: string } | null,
 *   rateReviewPercent: number,
 * }} ctx
 * @returns {{ status: 'failed'|'quarantined'|'ready', issues: object[], comparison: object }}
 */
export function assessExtraction(ctx) {
  const { output, source, allowSynthetic, instrument, previous, latestPublished, rateReviewPercent } = ctx;
  const issues = [];
  const add = (...args) => issues.push(issue(...args));
  const { content, version } = output;
  const label = `${output.instrument.type} ${output.instrument.code}`;

  // Provenance and identity.
  if (output.declaredSynthetic && !source.is_synthetic) {
    add('synthetic_mismatch', 'error', 'The document declares itself SYNTHETIC test data, but its source is not a synthetic source.', 'synthetic');
  }
  if (source.is_synthetic && !allowSynthetic) {
    add('synthetic_not_allowed', 'error', 'The document comes from a synthetic source, which is not allowed in this environment.');
  }
  if (!instrument) {
    add('instrument_unknown', 'warning', `No instrument ${label} exists in the knowledgebase. Create it before proposing a draft version.`, 'instrument');
  } else if (instrument.status === 'revoked') {
    add('instrument_revoked', 'quarantine', `Instrument ${label} is marked as revoked.`, 'instrument');
  }

  // The same checks that block submission of a draft, plus its warnings.
  const versionCheck = assessVersion({ effective_from: version.effectiveFrom, effective_to: version.effectiveTo }, content, { syntheticSource: false, allowSynthetic: true });
  for (const e of versionCheck.errors) add('version_invalid', 'error', e);
  for (const w of versionCheck.warnings) add('version_warning', 'warning', w);

  if (latestPublished && version.effectiveFrom <= latestPublished.effective_from) {
    add('not_after_current', 'quarantine',
      `The extracted version takes effect on ${version.effectiveFrom}, which is not after the latest published version (${latestPublished.version_label}, from ${latestPublished.effective_from}).`,
      'version.effectiveFrom');
  }

  // Internal plausibility of the extracted rates.
  for (const p of content.payComponents) {
    if (p.kind === 'minimum_rate' && p.amount !== null && compareDecimal(p.amount, '0') === 0) {
      add('rate_zero', 'quarantine', `Minimum rate ${p.component_key} is zero.`, 'content.payComponents');
    }
  }
  rateOrderIssues(content).forEach((i) => issues.push(i));

  // Comparison with the published version in effect on the extracted start date.
  let comparison = { changeClass: 'initial', previousVersionId: null };
  if (previous) {
    const before = comparableContent(previous.content);
    const after = comparableContent(content);
    const diff = compareContent(before, after);
    const rateChanges = [];
    const prevByKey = new Map(before.payComponents.map((p) => [componentKey(p), p]));
    for (const p of after.payComponents) {
      const old = prevByKey.get(componentKey(p));
      if (!old) continue;
      const redefined = ['kind', 'rate_basis', 'classification_key'].filter((f) => (old[f] ?? null) !== (p[f] ?? null));
      if (redefined.length) {
        add('component_redefined', 'quarantine', `Pay component ${p.component_key} changed its ${redefined.join(', ').replaceAll('_', ' ')}.`, 'content.payComponents');
        continue;
      }
      const from = rateOf(old);
      const to = rateOf(p);
      if (from === null || to === null || compareDecimal(from, to) === 0) continue;
      const change = { key: p.component_key, name: p.name, classificationKey: p.classification_key, rateBasis: p.rate_basis, from, to, difference: difference(from, to), changePercent: percentChange(from, to) };
      if (rateChanges.length < MAX_RATE_CHANGES) rateChanges.push(change);
      if (compareDecimal(to, from) < 0) {
        add('rate_decreased', 'quarantine', `${p.component_key} decreases from ${from} to ${to}.`, 'content.payComponents');
      } else if (exceedsPercent(from, to, rateReviewPercent)) {
        add('rate_change_large', 'quarantine', `${p.component_key} increases by ${change.changePercent}% (${from} → ${to}), more than the ${rateReviewPercent}% review threshold.`, 'content.payComponents');
      }
    }
    for (const r of diff.payComponents.removed) add('component_removed', 'quarantine', `Pay component ${r.key} is no longer present.`, 'content.payComponents');
    for (const r of diff.classifications.removed) add('classification_removed', 'quarantine', `Classification ${r.key} is no longer present.`, 'content.classifications');

    comparison = {
      changeClass: classifyChange(diff, sameMultiset(before.crossReferences, after.crossReferences)),
      previousVersionId: previous.version.id,
      previousVersionLabel: previous.version.version_label,
      previousEffectiveFrom: previous.version.effective_from,
      summary: diff.summary,
      rateChanges,
      rateChangesTruncated: rateChanges.length >= MAX_RATE_CHANGES,
    };
  }

  issues.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const status = issues.some((i) => i.severity === 'error') ? 'failed' : issues.some((i) => i.severity === 'quarantine') ? 'quarantined' : 'ready';
  return { status, issues: capIssues(issues), comparison };
}

export function capIssues(issues) {
  if (issues.length <= MAX_ISSUES) return issues;
  return [...issues.slice(0, MAX_ISSUES - 1), issue('issues_truncated', 'warning', `${issues.length - MAX_ISSUES + 1} further issues were not recorded.`)];
}

/**
 * Within one stream, minimum rates usually rise with the classification level.
 * A fall is flagged as a warning (it may be correct, e.g. for junior rates
 * expressed as separate classifications).
 */
export function rateOrderIssues(content) {
  const byKey = new Map(content.classifications.map((c) => [c.classification_key, c]));
  const groups = new Map();
  for (const p of content.payComponents) {
    const c = p.classification_key && byKey.get(p.classification_key);
    if (p.kind !== 'minimum_rate' || p.amount === null || !c || c.level_ordinal === null) continue;
    const g = canonicalJson([c.stream ?? null, p.rate_basis, p.employment_types ?? null, p.effective_from ?? null]);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push({ level: c.level_ordinal, key: p.component_key, amount: p.amount });
  }
  const out = [];
  for (const rows of groups.values()) {
    rows.sort((a, b) => a.level - b.level || (a.key < b.key ? -1 : 1));
    for (let i = 1; i < rows.length; i++) {
      if (rows[i].level > rows[i - 1].level && compareDecimal(rows[i].amount, rows[i - 1].amount) < 0) {
        out.push(issue('rate_order', 'warning', `${rows[i].key} (level ${rows[i].level}) is lower than ${rows[i - 1].key} (level ${rows[i - 1].level}).`, 'content.payComponents'));
      }
    }
  }
  return out;
}
