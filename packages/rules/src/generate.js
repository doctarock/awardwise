/**
 * Base rule generation (ADR-0023): a rule set derived mechanically from one
 * knowledgebase version's own data. No model, no guessing.
 *
 *   generateBaseRules({ version, content }) → { generator, definition, gaps, assumptions, summary }
 *
 * What it reads, and only when the data states it exactly:
 *   * the ordinary rate: the version's hourly minimum rates;
 *   * whole-day penalties for ordinary hours: a penalty whose description is
 *     exactly "Saturday", "Sunday" or "Public holiday", in a clause described
 *     as ordinary and penalty rates, for an employment type stated in the
 *     clause description. Penalties are per classification (MAPD keys them by
 *     base pay rate), so a rule names the family and the engine picks the
 *     employee's own component;
 *   * allowances with a structured basis, each claimed by its own code.
 *
 * Everything else is a gap, with the reason: hour-count conditions ("First 4
 * hours"), shift types, rosters, overtime thresholds, minimum engagement,
 * casual loading, wording-only allowances. Gaps never become rules. Where a
 * gap is ordinary time on known days (Saturday "first 4 hours", casual
 * ordinary hours), a notModelled rule makes the engine refuse those days, so
 * the gap is never paid at the ordinary rate.
 *
 * Pure and deterministic: the same content gives the same definition.
 */
import { validateDefinition, FORMAT } from './definition.js';

export const GENERATOR = 'awardwise-base-rules/1.0.0';

const SEPARATOR = ' — '; // the MAPD parser joins clause and penalty descriptions with it (ADR-0015)
const WHOLE_DAYS = { saturday: ['sat'], sunday: ['sun'], 'public holiday': ['public_holiday'] };
const DAY_PRIORITY = { sat: 1, sun: 2, public_holiday: 3 }; // a public holiday on a Sunday pays the holiday rate
const NOT_MODELLED = /shift|overtime|roster|weekend worker|apprentic|junior|trainee|on call|call[- ]back/i;
const ALLOWANCE_BASES = ['per_occasion', 'per_km', 'per_shift', 'per_hour', 'per_day', 'per_week'];
const ALL_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun', 'public_holiday'];
/** Days a penalty description starts with ("Saturday - First 4 hours" → sat), or null. */
function leadingDays(description) {
  const d = description.toLowerCase();
  if (d.startsWith('public holiday')) return ['public_holiday'];
  if (d.startsWith('saturday')) return ['sat'];
  if (d.startsWith('sunday')) return ['sun'];
  return null;
}

/** Employment types stated at the start of a clause description, or null. */
function employmentTypesOf(clauseDescription) {
  if (/^full-time and part-time\b/i.test(clauseDescription)) return ['full_time', 'part_time'];
  if (/^full-time\b/i.test(clauseDescription)) return ['full_time'];
  if (/^part-time\b/i.test(clauseDescription)) return ['part_time'];
  if (/^casual\b/i.test(clauseDescription)) return ['casual'];
  return null;
}

const familyOf = (key) => key.slice(0, key.lastIndexOf(':'));
const ruleId = (prefix, key) => `${prefix}-${key.replace(/^fwc:/, '').replace(/[^a-z0-9._-]+/g, '-')}`.slice(0, 64).replace(/-+$/, '');
const claimOf = (key) => key.replace(/^fwc:/, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);

/**
 * @param {{ version: { id: string, label: string }, content: { clauses: object[], classifications: object[], payComponents: object[] } }} args
 *   content rows as the knowledgebase stores them (component_key, kind, name, classification_key, rate_basis, percentage, clause_key, …).
 */
export function generateBaseRules({ version, content }) {
  const clauses = new Set(content.clauses.map((c) => c.clause_key));
  const gaps = [];
  const gap = (subject, reason, extra = {}) => gaps.push({ subject, reason, ...extra });
  const assumptions = [
    'The week starts on Monday (only per-week allowances use it).',
    'Each pay line is rounded half up to 2 decimal places.',
  ];

  // Ordinary rate: the hourly minimum rates the version states.
  const hourly = new Set(content.payComponents.filter((pc) => pc.kind === 'minimum_rate' && pc.rate_basis === 'per_hour').map((pc) => pc.classification_key));
  const withoutHourly = content.classifications.filter((c) => !hourly.has(c.classification_key)).map((c) => c.classification_key).sort();
  if (withoutHourly.length) {
    gap('ordinary_rate', 'These classifications have no hourly rate in the data, so calculations for them are refused.', { classificationKeys: withoutHourly });
  }

  // Penalties: one family per penalty definition.
  const families = new Map();
  for (const pc of content.payComponents.filter((x) => x.kind === 'penalty')) {
    const family = familyOf(pc.component_key);
    if (!families.has(family)) families.set(family, []);
    families.get(family).push(pc);
  }
  const candidates = [];
  const refused = []; // gaps of ordinary-time penalties: evaluation is refused on their days
  for (const [family, rows] of [...families].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const names = new Set(rows.map((r) => r.name));
    const name = rows[0].name;
    let refuse = null; // { days, employmentTypes, clauseKey } when the gap is ordinary time on known days
    const skip = (reason) => {
      gap('penalty', reason, { componentFamily: family, name, ...(refuse ? { refused: true } : {}) });
      if (refuse) refused.push({ family, reason, ...refuse });
    };
    if (names.size !== 1) { skip('The rows of this penalty have different descriptions.'); continue; }
    const at = name.lastIndexOf(SEPARATOR);
    if (at < 0) { skip('The description does not separate the clause from the penalty.'); continue; }
    const clauseDescription = name.slice(0, at).trim();
    const penaltyDescription = name.slice(at + SEPARATOR.length).trim();
    if (penaltyDescription.toLowerCase() === 'ordinary hours') {
      if (rows.every((r) => r.percentage === '100.0000' || r.percentage === '100')) continue; // the ordinary rate itself
      skip('Ordinary hours at a percentage other than 100 are not modelled.');
      continue;
    }
    if (NOT_MODELLED.test(clauseDescription)) { skip('It depends on shift type, roster, overtime or a special rate category, which the engine does not model.'); continue; }
    if (!/penalty rates/i.test(clauseDescription)) { skip('The clause is not described as ordinary and penalty rates.'); continue; }
    {
      // An ordinary-time penalty that is not modelled refuses the days it covers.
      const types = employmentTypesOf(clauseDescription);
      const clauseSet = new Set(rows.map((r) => r.clause_key));
      const casualOrdinary = types?.includes('casual');
      const lead = casualOrdinary ? ALL_DAYS : leadingDays(penaltyDescription);
      if (types && lead && clauseSet.size === 1 && clauses.has([...clauseSet][0])) refuse = { days: lead, employmentTypes: types, clauseKey: [...clauseSet][0] };
    }
    const days = WHOLE_DAYS[penaltyDescription.toLowerCase()];
    if (!days) { skip(`"${penaltyDescription}" is not a whole day (for example an hour-count condition), which needs the award text.`); continue; }
    const employmentTypes = employmentTypesOf(clauseDescription);
    if (!employmentTypes) { skip('The clause description does not state the employment type.'); continue; }
    if (employmentTypes.includes('casual')) { skip('Casual rates need the casual loading, which the data does not include.'); continue; }
    refuse = null; // from here on a skipped penalty is a data problem, not an unmodelled condition
    const clauseKeys = new Set(rows.map((r) => r.clause_key));
    const [clauseKey] = clauseKeys;
    if (clauseKeys.size !== 1 || !clauses.has(clauseKey)) { skip('The penalty does not cite exactly one clause of the version.'); continue; }
    if (rows.some((r) => r.rate_basis !== 'percentage_of_rate' || r.percentage === null || !r.classification_key)) {
      skip('Some rows are not a percentage of a classification\'s rate.');
      continue;
    }
    const perClassification = new Map();
    for (const r of rows) perClassification.set(r.classification_key, (perClassification.get(r.classification_key) ?? new Set()).add(r.component_key));
    if ([...perClassification.values()].some((keys) => keys.size > 1)) { skip('A classification has more than one component of this penalty.'); continue; }
    candidates.push({ family, name, clauseKey, days, employmentTypes, classifications: new Set(perClassification.keys()) });
  }

  // Two penalties for the same day, employment type and classification would be ambiguous: neither is used.
  const conflicted = new Set();
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const [a, b] = [candidates[i], candidates[j]];
      const overlap = a.days.some((d) => b.days.includes(d)) && a.employmentTypes.some((t) => b.employmentTypes.includes(t))
        && [...a.classifications].some((k) => b.classifications.has(k));
      if (overlap) conflicted.add(a.family).add(b.family);
    }
  }
  const penalties = [];
  for (const c of candidates) {
    if (conflicted.has(c.family)) {
      gap('penalty', 'Another penalty covers the same day, employment type and classification: which applies needs the award text.', { componentFamily: c.family, name: c.name });
      continue;
    }
    penalties.push({
      id: ruleId('pen', c.family), clauseKey: c.clauseKey, componentFamily: c.family, employmentTypes: c.employmentTypes,
      days: c.days, from: '00:00', to: '24:00', priority: DAY_PRIORITY[c.days[0]] * 10000 + penalties.length, casualLoading: 'included',
    });
  }

  // Refusals: one per penalty family whose ordinary-time condition is not expressed.
  // Casual: the "Ordinary hours" row is the casual base, so every day is refused for casual classifications.
  const notModelled = [];
  for (const r of refused) {
    if (notModelled.some((n) => n.componentFamily === r.family)) continue;
    notModelled.push({
      id: ruleId('nm', r.family), clauseKey: r.clauseKey, componentFamily: r.family, employmentTypes: r.employmentTypes, days: r.days,
      reason: r.reason.slice(0, 500),
    });
  }
  for (const [family, rows] of families) {
    const name = rows[0].name;
    const at = name.lastIndexOf(SEPARATOR);
    if (at < 0 || notModelled.some((n) => n.componentFamily === family)) continue;
    const clauseDescription = name.slice(0, at).trim();
    const penaltyDescription = name.slice(at + SEPARATOR.length).trim().toLowerCase();
    const clauseKey = rows[0].clause_key;
    if (penaltyDescription === 'ordinary hours' && /^casual\b/i.test(clauseDescription) && !NOT_MODELLED.test(clauseDescription) && clauses.has(clauseKey)) {
      notModelled.push({
        id: ruleId('nm', family), clauseKey, componentFamily: family, employmentTypes: ['casual'], days: ALL_DAYS,
        reason: 'Casual pay needs the casual loading, which the data does not include.',
      });
      gap('penalty', 'Casual ordinary hours need the casual loading, which the data does not include: casual calculations are refused.', { componentFamily: family, name, refused: true });
    }
  }
  notModelled.sort((a, b) => (a.id < b.id ? -1 : 1));

  // Allowances with a structured basis.
  const allowances = [];
  const claims = new Set();
  for (const pc of [...content.payComponents].filter((x) => ['wage_allowance', 'expense_allowance'].includes(x.kind))
    .sort((a, b) => (a.component_key < b.component_key ? -1 : 1))) {
    if (allowances.some((a) => a.componentKey === pc.component_key)) continue; // phased rows share a key
    const skip = (reason) => gap('allowance', reason, { componentKey: pc.component_key, name: pc.name });
    if (pc.rate_basis === 'as_stated') { skip(`Its basis is only wording ("${pc.conditions_text}"): a person must structure it.`); continue; }
    if (!ALLOWANCE_BASES.includes(pc.rate_basis)) { skip(`The engine does not apply ${pc.rate_basis} allowances.`); continue; }
    if (!pc.clause_key || !clauses.has(pc.clause_key)) { skip('It does not cite a clause of the version.'); continue; }
    const claim = claimOf(pc.component_key);
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(claim) || claims.has(claim)) { skip('No unique claim code can be formed from its key.'); continue; }
    claims.add(claim);
    allowances.push({ id: ruleId('allow', pc.component_key), clauseKey: pc.clause_key, componentKey: pc.component_key, claim });
  }

  gap('overtime', 'Overtime thresholds (hours per day or week) are not in the data: no overtime is calculated.');
  gap('minimum_engagement', 'Minimum engagement hours are not in the data: short shifts are not topped up.');
  if (!content.payComponents.some((pc) => pc.kind === 'loading')) gap('casual_loading', 'The data has no casual loading: casual employees get no penalty rules and no loading.');

  const definition = {
    format: FORMAT,
    weekStartsOn: 'mon',
    ordinaryRate: { basis: 'per_hour' },
    lineRounding: { places: 2, mode: 'half_up' },
    casualLoading: null,
    penalties,
    overtime: [],
    minimumEngagement: [],
    allowances,
    notModelled,
  };
  validateDefinition(definition);
  return {
    generator: GENERATOR,
    sourceVersion: { id: version.id, label: version.label },
    definition,
    assumptions,
    gaps,
    summary: {
      penaltyRules: penalties.length, allowanceRules: allowances.length, refusalRules: notModelled.length,
      penaltyGaps: gaps.filter((g) => g.subject === 'penalty').length, allowanceGaps: gaps.filter((g) => g.subject === 'allowance').length,
      classificationsWithoutHourlyRate: withoutHourly.length,
    },
  };
}
