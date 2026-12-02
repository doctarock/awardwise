/**
 * Rule definitions as data (format `awardwise.rules/1`, ADR-0017).
 *
 * A rule set says HOW an award's pay components apply: which component is the
 * ordinary rate, when a penalty applies, when overtime starts, the minimum
 * engagement, which claim triggers an allowance. It never contains an amount
 * or a percentage: those come from the knowledgebase version in effect, by
 * component key. Thresholds and time windows that the award states (e.g.
 * "after 7.6 hours", "between 7 pm and midnight") are part of the rule and
 * cite the clause they come from.
 *
 *   {
 *     format: 'awardwise.rules/1',
 *     weekStartsOn: 'mon',
 *     ordinaryRate: { basis: 'per_hour' }
 *                 | { basis: 'per_week', divisor: '38', rounding: { places: 4, mode: 'half_up' } },
 *     lineRounding: { places: 2, mode: 'half_up' },
 *     casualLoading: null | { id, clauseKey, componentKey, employmentTypes },
 *     penalties: [{ id, clauseKey, componentKey | componentFamily, employmentTypes, days, from, to, priority, casualLoading }],
 *     overtime: [{ id, clauseKey, employmentTypes, afterDailyHours, tiers: [{ firstHours?, componentKey }], casualLoading }],
 *     minimumEngagement: [{ id, clauseKey, employmentTypes, hours, casualLoading: 'additional' | 'not_applied' }],
 *     allowances: [{ id, clauseKey, componentKey, claim }],
 *     notModelled: [{ id, clauseKey, componentFamily, employmentTypes, days, reason }],   (ADR-0023)
 *     classification: {                                   (optional; Milestone 008, ADR-0018)
 *       duties: [{ code, description, clauseKey }],
 *       qualifications: [{ code, description }],
 *       criteria: [{ classificationKey, clauseKey, requirements: [
 *         { id, type: 'duties', anyOf | allOf: [duty codes], clauseKey? },
 *         { id, type: 'qualification', anyOf: [qualification codes], clauseKey? },
 *         { id, type: 'experience', minMonths, clauseKey? } ] }],
 *     },
 *     progression: {                                      (optional; Milestone 010, ADR-0021)
 *       paths: [{ id, from, to, clauseKey, requirements: [   every requirement cites a clause
 *         { id, type: 'service_at_level' | 'service_with_employer', minMonths, clauseKey },
 *         { id, type: 'qualification', anyOf: [codes from classification.qualifications], clauseKey },
 *         { id, type: 'competency', description, clauseKey } ] }],
 *     },
 *   }
 *
 * `componentFamily` (penalties, ADR-0023): instead of one component key, a key
 * prefix whose components are per classification, as MAPD penalties are (one
 * per base pay rate). The rule applies to an employee only when the family has
 * a component for their classification, and then uses exactly that one.
 *
 * `notModelled`: a penalty the award states but the rules do not express.
 * Evaluation is REFUSED (rule_not_modelled) for ordinary time on those days,
 * for those employment types and the classifications the family covers, so a
 * gap is never paid at the ordinary rate.
 *
 * `casualLoading` on penalties and overtime: 'included' (the component's
 * percentage already includes it, as MAPD casual rows do) or 'additional'
 * (the casual loading percentage is added to it).
 */
import { ROUNDING_MODES, compare, dec, DecimalError, fromInt, mul } from './decimal.js';

export const FORMAT = 'awardwise.rules/1';
export const EMPLOYMENT_TYPES = ['full_time', 'part_time', 'casual'];
export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_VALUES = [...DAYS, 'public_holiday'];
const RULE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CLAUSE_KEY = /^[A-Za-z0-9][A-Za-z0-9.()_-]{0,63}$/;
const COMPONENT_KEY = /^[a-z0-9][a-z0-9._:-]{0,149}$/;
const CLAIM = /^[a-z][a-z0-9_]{0,63}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
const TOP = ['format', 'weekStartsOn', 'ordinaryRate', 'lineRounding', 'casualLoading', 'penalties', 'overtime', 'minimumEngagement', 'allowances', 'notModelled', 'classification', 'progression'];

export class DefinitionError extends Error {
  constructor(problems) {
    super('The rule definition is invalid.');
    this.name = 'DefinitionError';
    this.problems = problems;
  }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const minutesOf = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/** Hours as a decimal string → whole minutes, or null if not a whole number of minutes. */
export function hoursToMinutes(hours) {
  const minutes = mul(dec(hours), fromInt(60));
  const whole = minutes.int / 10n ** BigInt(minutes.scale);
  return compare(minutes, { int: whole, scale: 0 }) === 0 && whole > 0n ? Number(whole) : null;
}

/** Validate a definition. Returns it unchanged when valid; throws DefinitionError listing every problem. */
export function validateDefinition(def) {
  const problems = [];
  const fail = (field, message) => problems.push({ field, message });
  if (!isObject(def)) throw new DefinitionError([{ field: '', message: 'must be an object' }]);
  for (const k of Object.keys(def)) if (!TOP.includes(k)) fail(k, 'is not a recognised field');
  if (def.format !== FORMAT) fail('format', `must be "${FORMAT}"`);
  if (!DAYS.includes(def.weekStartsOn)) fail('weekStartsOn', `must be one of: ${DAYS.join(', ')}`);

  const rounding = (field, r, maxPlaces) => {
    if (!isObject(r)) return fail(field, 'must be an object with places and mode');
    if (!Number.isInteger(r.places) || r.places < 0 || r.places > maxPlaces) fail(`${field}.places`, `must be a whole number from 0 to ${maxPlaces}`);
    if (!ROUNDING_MODES.includes(r.mode)) fail(`${field}.mode`, `must be one of: ${ROUNDING_MODES.join(', ')}`);
  };
  const decimal = (field, v) => {
    try {
      const d = dec(v);
      if (d.int <= 0n) fail(field, 'must be more than zero');
      return d;
    } catch (err) {
      if (!(err instanceof DecimalError)) throw err;
      fail(field, 'must be a decimal string such as "38" or "7.6"');
      return null;
    }
  };

  const o = def.ordinaryRate;
  if (!isObject(o)) fail('ordinaryRate', 'is required');
  else if (o.basis === 'per_hour') {
    for (const k of Object.keys(o)) if (k !== 'basis') fail(`ordinaryRate.${k}`, 'is not allowed with basis per_hour');
  } else if (o.basis === 'per_week') {
    decimal('ordinaryRate.divisor', o.divisor);
    rounding('ordinaryRate.rounding', o.rounding, 6);
  } else fail('ordinaryRate.basis', 'must be per_hour or per_week');
  rounding('lineRounding', def.lineRounding, 4);

  const ids = new Set();
  const common = (field, r, { component = true } = {}) => {
    if (!isObject(r)) return fail(field, 'must be an object'), false;
    if (typeof r.id !== 'string' || !RULE_ID.test(r.id)) fail(`${field}.id`, 'must be a rule id (lower case, digits, . _ -)');
    else if (ids.has(r.id)) fail(`${field}.id`, `duplicate rule id ${r.id}`);
    else ids.add(r.id);
    if (typeof r.clauseKey !== 'string' || !CLAUSE_KEY.test(r.clauseKey)) fail(`${field}.clauseKey`, 'must cite a clause key');
    if (component && (typeof r.componentKey !== 'string' || !COMPONENT_KEY.test(r.componentKey))) fail(`${field}.componentKey`, 'must name a pay component key');
    return true;
  };
  const types = (field, v) => {
    if (!Array.isArray(v) || v.length === 0 || !v.every((t) => EMPLOYMENT_TYPES.includes(t)) || new Set(v).size !== v.length) {
      fail(field, `must be a non-empty list of distinct: ${EMPLOYMENT_TYPES.join(', ')}`);
      return [];
    }
    return v;
  };
  const loadingMode = (field, v) => {
    if (!['included', 'additional'].includes(v)) fail(field, 'must be included or additional');
  };
  const list = (name) => {
    const v = def[name] ?? [];
    if (!Array.isArray(v)) return fail(name, 'must be a list'), [];
    return v;
  };

  if (def.casualLoading !== null && def.casualLoading !== undefined) {
    if (common('casualLoading', def.casualLoading)) types('casualLoading.employmentTypes', def.casualLoading.employmentTypes);
  }

  const priorities = new Set();
  list('penalties').forEach((p, i) => {
    const f = `penalties[${i}]`;
    const family = isObject(p) && p.componentFamily !== undefined;
    if (!common(f, p, { component: !family })) return;
    if (family) {
      if (p.componentKey !== undefined) fail(`${f}.componentKey`, 'must be absent when componentFamily is given');
      if (typeof p.componentFamily !== 'string' || !COMPONENT_KEY.test(p.componentFamily)) fail(`${f}.componentFamily`, 'must be a pay component key prefix');
    }
    types(`${f}.employmentTypes`, p.employmentTypes);
    if (!Array.isArray(p.days) || p.days.length === 0 || !p.days.every((d) => DAY_VALUES.includes(d))) fail(`${f}.days`, `must be a non-empty list of: ${DAY_VALUES.join(', ')}`);
    if (typeof p.from !== 'string' || !TIME.test(p.from)) fail(`${f}.from`, 'must be a time HH:MM');
    if (typeof p.to !== 'string' || !TIME.test(p.to)) fail(`${f}.to`, 'must be a time HH:MM (24:00 for midnight at the end of the day)');
    else if (TIME.test(p.from ?? '') && minutesOf(p.to) <= minutesOf(p.from)) fail(`${f}.to`, 'must be after from (split windows that cross midnight into two rules)');
    if (!Number.isInteger(p.priority)) fail(`${f}.priority`, 'must be a whole number');
    else if (priorities.has(p.priority)) fail(`${f}.priority`, `duplicate priority ${p.priority}: each penalty needs its own, so overlaps are never ambiguous`);
    else priorities.add(p.priority);
    loadingMode(`${f}.casualLoading`, p.casualLoading);
  });

  const once = (name) => {
    const seen = new Set();
    return (field, t) => {
      for (const x of t) {
        if (seen.has(x)) fail(field, `more than one ${name} rule applies to ${x}`);
        seen.add(x);
      }
    };
  };
  const overtimeOnce = once('overtime');
  list('overtime').forEach((r, i) => {
    const f = `overtime[${i}]`;
    if (!common(f, r, { component: false })) return;
    overtimeOnce(`${f}.employmentTypes`, types(`${f}.employmentTypes`, r.employmentTypes));
    if (decimal(`${f}.afterDailyHours`, r.afterDailyHours) && hoursToMinutes(r.afterDailyHours) === null) fail(`${f}.afterDailyHours`, 'must be a whole number of minutes');
    if (!Array.isArray(r.tiers) || r.tiers.length === 0) fail(`${f}.tiers`, 'must be a non-empty list');
    else r.tiers.forEach((t, j) => {
      const tf = `${f}.tiers[${j}]`;
      if (!isObject(t)) return fail(tf, 'must be an object');
      if (typeof t.componentKey !== 'string' || !COMPONENT_KEY.test(t.componentKey)) fail(`${tf}.componentKey`, 'must name a pay component key');
      const last = j === r.tiers.length - 1;
      if (last && t.firstHours !== undefined) fail(`${tf}.firstHours`, 'must be absent on the last tier (it covers the remaining hours)');
      if (!last && (decimal(`${tf}.firstHours`, t.firstHours) && hoursToMinutes(t.firstHours) === null)) fail(`${tf}.firstHours`, 'must be a whole number of minutes');
    });
    loadingMode(`${f}.casualLoading`, r.casualLoading);
  });

  const minimumOnce = once('minimum engagement');
  list('minimumEngagement').forEach((r, i) => {
    const f = `minimumEngagement[${i}]`;
    if (!common(f, r, { component: false })) return;
    minimumOnce(`${f}.employmentTypes`, types(`${f}.employmentTypes`, r.employmentTypes));
    if (decimal(`${f}.hours`, r.hours) && hoursToMinutes(r.hours) === null) fail(`${f}.hours`, 'must be a whole number of minutes');
    if (!['additional', 'not_applied'].includes(r.casualLoading)) fail(`${f}.casualLoading`, 'must be additional or not_applied (whether casual loading is paid on the top-up)');
  });

  list('allowances').forEach((r, i) => {
    const f = `allowances[${i}]`;
    if (!common(f, r)) return;
    if (typeof r.claim !== 'string' || !CLAIM.test(r.claim)) fail(`${f}.claim`, 'must be a claim code (lower case, digits, _)');
  });

  list('notModelled').forEach((r, i) => {
    const f = `notModelled[${i}]`;
    if (!common(f, r, { component: false })) return;
    if (typeof r.componentFamily !== 'string' || !COMPONENT_KEY.test(r.componentFamily)) fail(`${f}.componentFamily`, 'must be a pay component key prefix');
    types(`${f}.employmentTypes`, r.employmentTypes);
    if (!Array.isArray(r.days) || r.days.length === 0 || !r.days.every((d) => DAY_VALUES.includes(d))) fail(`${f}.days`, `must be a non-empty list of: ${DAY_VALUES.join(', ')}`);
    if (typeof r.reason !== 'string' || r.reason.length < 1 || r.reason.length > 500) fail(`${f}.reason`, 'must say why, in at most 500 characters');
  });

  if (def.classification !== undefined) validateClassification(def.classification, fail);
  if (def.progression !== undefined) validateProgression(def.progression, def.classification, fail);

  if (problems.length) throw new DefinitionError(problems.slice(0, 200));
  return def;
}

const CODE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CLASSIFICATION_KEY = /^[a-z0-9][a-z0-9._-]{0,99}$/;

/** The optional classification section: a catalogue of duties and qualifications, and criteria per classification. */
function validateClassification(c, fail) {
  const f = 'classification';
  if (!isObject(c)) return fail(f, 'must be an object');
  for (const k of Object.keys(c)) if (!['duties', 'qualifications', 'criteria'].includes(k)) fail(`${f}.${k}`, 'is not a recognised field');
  const catalogue = (name, withClause) => {
    const codes = new Set();
    const list = c[name] ?? [];
    if (!Array.isArray(list)) return fail(`${f}.${name}`, 'must be a list'), codes;
    list.forEach((x, i) => {
      const xf = `${f}.${name}[${i}]`;
      if (!isObject(x)) return fail(xf, 'must be an object');
      if (typeof x.code !== 'string' || !CODE.test(x.code)) fail(`${xf}.code`, 'must be a code (lower case, digits, . _ -)');
      else if (codes.has(x.code)) fail(`${xf}.code`, `duplicate code ${x.code}`);
      else codes.add(x.code);
      if (typeof x.description !== 'string' || !x.description.trim() || x.description.length > 1000) fail(`${xf}.description`, 'must be text of at most 1000 characters');
      if (withClause && (typeof x.clauseKey !== 'string' || !CLAUSE_KEY.test(x.clauseKey))) fail(`${xf}.clauseKey`, 'must cite a clause key');
    });
    return codes;
  };
  const duties = catalogue('duties', true);
  const qualifications = catalogue('qualifications', false);
  const criteria = c.criteria ?? [];
  if (!Array.isArray(criteria)) return fail(`${f}.criteria`, 'must be a list');
  const keys = new Set();
  criteria.forEach((cr, i) => {
    const cf = `${f}.criteria[${i}]`;
    if (!isObject(cr)) return fail(cf, 'must be an object');
    if (typeof cr.classificationKey !== 'string' || !CLASSIFICATION_KEY.test(cr.classificationKey)) fail(`${cf}.classificationKey`, 'must be a classification key');
    else if (keys.has(cr.classificationKey)) fail(`${cf}.classificationKey`, `duplicate criteria for ${cr.classificationKey}`);
    else keys.add(cr.classificationKey);
    if (typeof cr.clauseKey !== 'string' || !CLAUSE_KEY.test(cr.clauseKey)) fail(`${cf}.clauseKey`, 'must cite a clause key');
    if (!Array.isArray(cr.requirements) || cr.requirements.length === 0) return fail(`${cf}.requirements`, 'must be a non-empty list');
    const ids = new Set();
    cr.requirements.forEach((r, j) => {
      const rf = `${cf}.requirements[${j}]`;
      if (!isObject(r)) return fail(rf, 'must be an object');
      if (typeof r.id !== 'string' || !RULE_ID.test(r.id)) fail(`${rf}.id`, 'must be a requirement id');
      else if (ids.has(r.id)) fail(`${rf}.id`, `duplicate requirement id ${r.id}`);
      else ids.add(r.id);
      if (r.clauseKey !== undefined && (typeof r.clauseKey !== 'string' || !CLAUSE_KEY.test(r.clauseKey))) fail(`${rf}.clauseKey`, 'must cite a clause key');
      const codes = (field, known, what) => {
        const v = r[field];
        if (!Array.isArray(v) || v.length === 0 || new Set(v).size !== v.length) return fail(`${rf}.${field}`, `must be a non-empty list of distinct ${what} codes`);
        for (const code of v) if (!known.has(code)) fail(`${rf}.${field}`, `${code} is not in the ${what} catalogue`);
      };
      if (r.type === 'duties') {
        if ((r.anyOf === undefined) === (r.allOf === undefined)) fail(rf, 'needs exactly one of anyOf or allOf');
        else codes(r.anyOf !== undefined ? 'anyOf' : 'allOf', duties, 'duty');
      } else if (r.type === 'qualification') {
        codes('anyOf', qualifications, 'qualification');
      } else if (r.type === 'experience') {
        if (!Number.isInteger(r.minMonths) || r.minMonths < 1 || r.minMonths > 600) fail(`${rf}.minMonths`, 'must be a whole number of months from 1 to 600');
      } else fail(`${rf}.type`, 'must be duties, qualification or experience');
    });
  });
}

/**
 * The optional progression section. No invented requirements: every path and
 * every requirement cites a clause (and the evaluator refuses a clause that is
 * not in the version).
 */
function validateProgression(pr, classification, fail) {
  const f = 'progression';
  if (!isObject(pr)) return fail(f, 'must be an object');
  for (const k of Object.keys(pr)) if (k !== 'paths') fail(`${f}.${k}`, 'is not a recognised field');
  if (!Array.isArray(pr.paths) || pr.paths.length === 0) return fail(`${f}.paths`, 'must be a non-empty list');
  const qualifications = new Set((classification?.qualifications ?? []).map((q) => q.code));
  const ids = new Set();
  const edges = new Set();
  pr.paths.forEach((path, i) => {
    const pf = `${f}.paths[${i}]`;
    if (!isObject(path)) return fail(pf, 'must be an object');
    if (typeof path.id !== 'string' || !RULE_ID.test(path.id)) fail(`${pf}.id`, 'must be a path id');
    else if (ids.has(path.id)) fail(`${pf}.id`, `duplicate path id ${path.id}`);
    else ids.add(path.id);
    for (const end of ['from', 'to']) if (typeof path[end] !== 'string' || !CLASSIFICATION_KEY.test(path[end])) fail(`${pf}.${end}`, 'must be a classification key');
    if (path.from && path.from === path.to) fail(`${pf}.to`, 'must differ from from');
    if (edges.has(`${path.from}>${path.to}`)) fail(pf, `duplicate path from ${path.from} to ${path.to}`);
    edges.add(`${path.from}>${path.to}`);
    if (typeof path.clauseKey !== 'string' || !CLAUSE_KEY.test(path.clauseKey)) fail(`${pf}.clauseKey`, 'must cite the clause that provides for the progression');
    if (!Array.isArray(path.requirements) || path.requirements.length === 0) return fail(`${pf}.requirements`, 'must be a non-empty list');
    const rids = new Set();
    path.requirements.forEach((r, j) => {
      const rf = `${pf}.requirements[${j}]`;
      if (!isObject(r)) return fail(rf, 'must be an object');
      if (typeof r.id !== 'string' || !RULE_ID.test(r.id)) fail(`${rf}.id`, 'must be a requirement id');
      else if (rids.has(r.id)) fail(`${rf}.id`, `duplicate requirement id ${r.id}`);
      else rids.add(r.id);
      if (typeof r.clauseKey !== 'string' || !CLAUSE_KEY.test(r.clauseKey)) fail(`${rf}.clauseKey`, 'is required: every requirement must cite the clause it comes from');
      if (r.type === 'service_at_level' || r.type === 'service_with_employer') {
        if (!Number.isInteger(r.minMonths) || r.minMonths < 1 || r.minMonths > 600) fail(`${rf}.minMonths`, 'must be a whole number of months from 1 to 600');
      } else if (r.type === 'qualification') {
        if (!Array.isArray(r.anyOf) || r.anyOf.length === 0) fail(`${rf}.anyOf`, 'must be a non-empty list of qualification codes');
        else for (const code of r.anyOf) if (!qualifications.has(code)) fail(`${rf}.anyOf`, `${code} is not in classification.qualifications`);
      } else if (r.type === 'competency') {
        if (typeof r.description !== 'string' || !r.description.trim() || r.description.length > 1000) fail(`${rf}.description`, 'must describe the competency (at most 1000 characters)');
      } else fail(`${rf}.type`, 'must be service_at_level, service_with_employer, qualification or competency');
    });
  });
}
