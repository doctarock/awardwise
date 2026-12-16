/**
 * Entitlements for one classification and employment type on one date
 * (Milestone 012, ADR-0027): what the award data and the rule set in effect
 * say the employee is entitled to, for the employee portal.
 *
 * Pure and read-only. Nothing is invented: every amount and percentage comes
 * from a knowledgebase pay component, every rule from the rule set, and every
 * item cites its clause. What the data does not state is listed under `gaps`
 * instead of being filled in. Component selection follows the evaluator
 * (evaluate.js): a component in effect on the date, the latest when several
 * are; the ordinary hourly rate is derived exactly as a calculation would.
 */
import { dec, divRound, toPlain } from './decimal.js';

export const ENTITLEMENTS_ENGINE = 'awardwise-entitlements/1.0.0';

const effectiveOn = (pc, date) => (!pc.effective_from || pc.effective_from <= date) && (!pc.effective_to || date < pc.effective_to);
const byLatest = (a, b) => ((b.effective_from ?? '') > (a.effective_from ?? '') ? 1 : (b.effective_from ?? '') < (a.effective_from ?? '') ? -1 : 0);
const appliesToType = (pc, type) => !pc.employment_types || pc.employment_types.includes(type);

/**
 * @param {{
 *   definition: object, version: { id, label }, ruleSet: { id, label },
 *   content: { clauses: object[], classifications: object[], payComponents: object[] },
 *   classificationKey: string, employmentType: 'full_time'|'part_time'|'casual', asAt: string,
 * }} args
 */
export function entitlementsFor({ definition, version, ruleSet, content, classificationKey, employmentType, asAt }) {
  const gaps = [];
  const headings = new Map(content.clauses.map((c) => [c.clause_key, c.heading ?? null]));
  const cite = (clauseKey) => ({ clauseKey, clauseHeading: headings.get(clauseKey) ?? null });
  const classification = content.classifications.find((c) => c.classification_key === classificationKey);
  if (!classification) {
    return {
      engine: ENTITLEMENTS_ENGINE, asAt, employmentType, version, ruleSet, classification: null, minimumRates: [], ordinaryHourlyRate: null,
      casualLoading: null, penalties: [], overtime: [], minimumEngagement: null, allowances: [], notModelled: [],
      gaps: [{ item: 'classification', message: `Classification ${classificationKey} is not in ${version.label}.` }],
    };
  }

  const inEffect = content.payComponents.filter((pc) => effectiveOn(pc, asAt));
  const latestOf = (key) => inEffect.filter((pc) => pc.component_key === key).sort(byLatest)[0] ?? null;
  const amountOf = (pc) => ({ basis: pc.rate_basis, amount: pc.amount ?? null, percentage: pc.percentage ?? null, conditions: pc.conditions_text ?? null });

  // Minimum rates stated for the classification.
  const rateKeys = [...new Set(inEffect.filter((pc) => pc.kind === 'minimum_rate' && pc.classification_key === classificationKey && appliesToType(pc, employmentType)).map((pc) => pc.component_key))];
  const minimumRates = rateKeys.map(latestOf).map((pc) => ({ componentKey: pc.component_key, name: pc.name ?? pc.component_key, ...amountOf(pc), ...cite(pc.clause_key) }));
  if (minimumRates.length === 0) gaps.push({ item: 'minimum_rate', message: `${version.label} states no minimum rate for ${classification.title} on ${asAt}.` });

  // The ordinary hourly rate, as a calculation derives it.
  let ordinaryHourlyRate = null;
  const o = definition?.ordinaryRate;
  if (o) {
    const candidates = rateKeys.map(latestOf).filter((pc) => pc.rate_basis === o.basis);
    if (candidates.length === 1) {
      const pc = candidates[0];
      const amount = dec(pc.amount);
      const rate = o.basis === 'per_hour' ? amount : divRound(amount, dec(o.divisor), o.rounding.places, o.rounding.mode);
      ordinaryHourlyRate = {
        hourlyRate: toPlain(rate), fromComponent: pc.component_key, basis: o.basis, amount: toPlain(amount),
        ...(o.basis === 'per_week' ? { divisor: o.divisor, rounding: o.rounding } : {}), ...cite(pc.clause_key),
      };
    } else {
      gaps.push({ item: 'ordinary_rate', message: `The rules need exactly one minimum rate ${o.basis.replace('_', ' ')} for ${classification.title}; the data has ${candidates.length}.` });
    }
  }

  const forType = (list) => (list ?? []).filter((r) => r.employmentTypes.includes(employmentType));
  const percentOf = (key, what) => {
    const pc = latestOf(key);
    if (!pc) {
      gaps.push({ item: what, message: `Pay component ${key} is not in effect on ${asAt}.` });
      return null;
    }
    return { componentKey: pc.component_key, name: pc.name ?? pc.component_key, ...amountOf(pc) };
  };

  // Casual loading.
  let casualLoading = null;
  const cl = definition?.casualLoading;
  if (cl && cl.employmentTypes.includes(employmentType)) {
    const pc = percentOf(cl.componentKey, 'casual_loading');
    if (pc) casualLoading = { ...pc, ...cite(cl.clauseKey) };
  }

  // Penalties: the rule says when; the component says how much. Families resolve to this classification's component.
  const penalties = [];
  for (const p of forType(definition?.penalties)) {
    let key = p.componentKey;
    if (p.componentFamily) {
      const keys = [...new Set(inEffect.filter((pc) => pc.component_key.startsWith(`${p.componentFamily}:`) && pc.classification_key === classificationKey).map((pc) => pc.component_key))];
      if (keys.length !== 1) continue; // the family states nothing (or is ambiguous) for this classification
      [key] = keys;
    }
    const pc = percentOf(key, `penalty:${p.id}`);
    if (pc) penalties.push({ id: p.id, days: p.days, from: p.from, to: p.to, casualLoading: p.casualLoading, ...pc, ...cite(p.clauseKey) });
  }

  const overtime = forType(definition?.overtime).map((r) => ({
    id: r.id, afterDailyHours: r.afterDailyHours, casualLoading: r.casualLoading, ...cite(r.clauseKey),
    tiers: r.tiers.map((t) => ({ firstHours: t.firstHours ?? null, ...(percentOf(t.componentKey, `overtime:${r.id}`) ?? { componentKey: t.componentKey, missing: true }) })),
  }));

  const [me] = forType(definition?.minimumEngagement);
  const minimumEngagement = me ? { id: me.id, hours: me.hours, casualLoading: me.casualLoading, ...cite(me.clauseKey) } : null;

  // Allowances the data states for everyone, or for this classification, and this employment type.
  const allowanceKeys = [...new Set(inEffect
    .filter((pc) => ['wage_allowance', 'expense_allowance'].includes(pc.kind) && (!pc.classification_key || pc.classification_key === classificationKey) && appliesToType(pc, employmentType))
    .map((pc) => pc.component_key))];
  const modelled = new Set((definition?.allowances ?? []).map((a) => a.componentKey));
  const allowances = allowanceKeys.map(latestOf).map((pc) => ({
    componentKey: pc.component_key, name: pc.name ?? pc.component_key, kind: pc.kind, ...amountOf(pc), calculated: modelled.has(pc.component_key), ...cite(pc.clause_key),
  })).sort((a, b) => a.name.localeCompare(b.name));

  // What the award states but the rules do not express: said plainly, never left out.
  const notModelled = forType(definition?.notModelled)
    .filter((r) => inEffect.some((pc) => pc.component_key.startsWith(`${r.componentFamily}:`) && pc.classification_key === classificationKey))
    .map((r) => ({ id: r.id, days: r.days, reason: r.reason, ...cite(r.clauseKey) }));

  return {
    engine: ENTITLEMENTS_ENGINE, asAt, employmentType, version, ruleSet,
    classification: { key: classification.classification_key, title: classification.title, ...(classification.clause_key ? cite(classification.clause_key) : {}) },
    minimumRates, ordinaryHourlyRate, casualLoading, penalties, overtime, minimumEngagement, allowances, notModelled, gaps,
  };
}
