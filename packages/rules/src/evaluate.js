/**
 * The rules engine: a pure, deterministic evaluation of shifts against a rule
 * set and a knowledgebase version (ADR-0017).
 *
 *   evaluate({ definition, ruleSet, version, content, input }) → result
 *
 * No database, clock, randomness or floating point. The same inputs always
 * give a byte-identical result (canonical JSON), which records the engine
 * version and the hashes of the definition, the content and the input.
 *
 * Semantics (fixed by the engine; everything award-specific is rule data):
 *  - Times are local wall-clock times ("YYYY-MM-DDTHH:MM"); unpaid breaks are
 *    explicit intervals and are not paid.
 *  - Overtime: in each shift, worked minutes after the rule's daily threshold
 *    (in time order) are overtime, split across the tiers in order. Overtime
 *    minutes are paid at the overtime tier only (no penalty on top) and are
 *    attributed to the shift's start date.
 *  - Ordinary minutes are split at midnight and at the windows of the penalty
 *    rules for that day (weekday, or public holiday). Where several apply,
 *    the highest priority wins (priorities are unique). Otherwise 100 %.
 *  - Casual loading is a separate line on ordinary minutes, and on penalty,
 *    overtime or minimum-engagement minutes whose rule says 'additional'.
 *  - Minimum engagement: a shift with fewer worked minutes than the minimum is
 *    topped up at the ordinary rate on its start date.
 *  - Every line is rounded once, by the rule set's lineRounding; the total is
 *    the sum of the rounded lines.
 *  - Anything the engine cannot apply exactly (missing or ambiguous component,
 *    `as_stated` basis, uncited clause) is an error, never a guess.
 */
import { createHash } from 'node:crypto';
import { add, dec, divRound, fromInt, mul, sum, toFixed, toPlain } from './decimal.js';
import { DAYS, DefinitionError, EMPLOYMENT_TYPES, hoursToMinutes, minutesOf, validateDefinition } from './definition.js';

export const ENGINE = 'awardwise-rules/1.2.0';
const HUNDRED = dec('100');
const MINUTES_PER_HOUR = dec('60');
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SHIFT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CLAIM = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_SHIFTS = 500;

export class EvaluationError extends Error {
  constructor(code, message, problems = []) {
    super(message);
    this.name = 'EvaluationError';
    this.code = code;
    this.problems = problems;
  }
}

// ------------------------------------------------------------ canonical form

/** Canonical JSON: sorted keys, no whitespace. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new EvaluationError('not_canonical', 'Only whole numbers may appear as JSON numbers.');
  return JSON.stringify(value);
}
export const sha256 = (value) => createHash('sha256').update(canonical(value)).digest('hex');

// ------------------------------------------------------------ time helpers

function parseLocal(s) {
  const m = DATETIME.exec(s ?? '');
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (h > 23) return null;
  const ms = Date.UTC(y, mo - 1, d, h, mi);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return ms / 60000;
}
const validDate = (s) => {
  const m = DATE.exec(s ?? '');
  return Boolean(m) && parseLocal(`${s}T00:00`) !== null;
};
const dateOf = (minute) => new Date(minute * 60000).toISOString().slice(0, 10);
const timeOf = (minute) => new Date(minute * 60000).toISOString().slice(11, 16);
const dayStart = (minute) => Math.floor(minute / 1440) * 1440;
const dowOf = (date) => DAYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7];
function weekOf(date, weekStartsOn) {
  const start = parseLocal(`${date}T00:00`);
  const back = (DAYS.indexOf(dowOf(date)) - DAYS.indexOf(weekStartsOn) + 7) % 7;
  return dateOf(start - back * 1440);
}

// ------------------------------------------------------------ input

function validateInput(input) {
  const problems = [];
  const fail = (field, message) => { if (problems.length < 200) problems.push({ field, message }); };
  if (input === null || typeof input !== 'object') throw new EvaluationError('input_invalid', 'The input must be an object.');
  const e = input.employee ?? {};
  if (typeof e.classificationKey !== 'string' || !e.classificationKey) fail('employee.classificationKey', 'is required');
  if (!EMPLOYMENT_TYPES.includes(e.employmentType)) fail('employee.employmentType', `must be one of: ${EMPLOYMENT_TYPES.join(', ')}`);
  const holidays = input.publicHolidays ?? [];
  if (!Array.isArray(holidays) || !holidays.every(validDate)) fail('publicHolidays', 'must be a list of dates (YYYY-MM-DD)');
  const shifts = input.shifts;
  if (!Array.isArray(shifts) || shifts.length === 0 || shifts.length > MAX_SHIFTS) {
    fail('shifts', `must be a list of 1 to ${MAX_SHIFTS} shifts`);
    throw new EvaluationError('input_invalid', 'The input is invalid.', problems);
  }
  const ids = new Set();
  const parsed = shifts.map((s, i) => {
    const f = `shifts[${i}]`;
    if (typeof s?.id !== 'string' || !SHIFT_ID.test(s.id)) fail(`${f}.id`, 'must be a shift id');
    else if (ids.has(s.id)) fail(`${f}.id`, `duplicate shift id ${s.id}`);
    else ids.add(s.id);
    const start = parseLocal(s?.start);
    const end = parseLocal(s?.end);
    if (start === null) fail(`${f}.start`, 'must be a local date-time YYYY-MM-DDTHH:MM');
    if (end === null) fail(`${f}.end`, 'must be a local date-time YYYY-MM-DDTHH:MM');
    if (start !== null && end !== null && (end <= start || end - start > 1440)) fail(`${f}.end`, 'must be after start, and within 24 hours of it');
    const breaks = (s?.breaks ?? []).map((b, j) => {
      const bs = parseLocal(b?.start);
      const be = parseLocal(b?.end);
      if (bs === null || be === null || be <= bs || bs < start || be > end) fail(`${f}.breaks[${j}]`, 'must be an interval within the shift');
      return [bs, be];
    }).sort((a, b) => a[0] - b[0]);
    for (let j = 1; j < breaks.length; j++) if (breaks[j][0] < breaks[j - 1][1]) fail(`${f}.breaks`, 'must not overlap');
    const claims = (s?.claims ?? []).map((c, j) => {
      if (typeof c?.code !== 'string' || !CLAIM.test(c.code)) fail(`${f}.claims[${j}].code`, 'must be a claim code');
      if (c?.quantity !== undefined) {
        try {
          if (dec(c.quantity).int <= 0n) fail(`${f}.claims[${j}].quantity`, 'must be more than zero');
        } catch {
          fail(`${f}.claims[${j}].quantity`, 'must be a decimal string');
        }
      }
      return c;
    });
    return { id: s?.id, start, end, breaks, claims, index: i };
  });
  const ordered = [...parsed].sort((a, b) => a.start - b.start);
  for (let i = 1; i < ordered.length; i++) if (ordered[i].start < ordered[i - 1].end) fail(`shifts[${ordered[i].index}]`, 'overlaps another shift');
  if (problems.length) throw new EvaluationError('input_invalid', 'The input is invalid.', problems);
  return { employee: e, holidays: new Set(holidays), shifts: ordered };
}

// ------------------------------------------------------------ the engine

/**
 * @param {{
 *   definition: object,
 *   ruleSet: { id: string, label: string, effectiveFrom: string, effectiveTo: string|null },
 *   version: { id: string, label: string, effectiveFrom: string, effectiveTo: string|null },
 *   content: { clauses: object[], classifications: object[], payComponents: object[] },   rows as the knowledgebase stores them
 *   input: { employee: { classificationKey, employmentType }, shifts: object[], publicHolidays?: string[] },
 * }} args
 */
export function evaluate({ definition, ruleSet, version, content, input }) {
  try {
    validateDefinition(definition);
  } catch (err) {
    if (err instanceof DefinitionError) throw new EvaluationError('definition_invalid', err.message, err.problems);
    throw err;
  }
  const { employee, holidays, shifts } = validateInput(input);
  const type = employee.employmentType;
  const { places, mode } = definition.lineRounding;
  const trace = [];
  const lines = [];

  // Every shift must fall in the version and the rule set.
  const inRange = (date, r) => date >= r.effectiveFrom && (!r.effectiveTo || date < r.effectiveTo);
  for (const s of shifts) {
    const date = dateOf(s.start);
    if (!inRange(date, version)) throw new EvaluationError('version_not_in_effect', `Shift ${s.id} (${date}) is outside knowledgebase version ${version.label}.`);
    if (!inRange(date, ruleSet)) throw new EvaluationError('rule_set_not_in_effect', `Shift ${s.id} (${date}) is outside rule set ${ruleSet.label}.`);
  }

  // Content indexes and citations.
  const clauses = new Set(content.clauses.map((c) => c.clause_key));
  if (!content.classifications.some((c) => c.classification_key === employee.classificationKey)) {
    throw new EvaluationError('classification_unknown', `Classification ${employee.classificationKey} is not in version ${version.label}.`);
  }
  const allRules = [
    ...(definition.casualLoading ? [definition.casualLoading] : []),
    ...(definition.penalties ?? []), ...(definition.overtime ?? []), ...(definition.minimumEngagement ?? []), ...(definition.allowances ?? []),
    ...(definition.notModelled ?? []),
  ];
  const uncited = allRules.filter((r) => !clauses.has(r.clauseKey)).map((r) => ({ field: r.id, message: `cites clause ${r.clauseKey}, which is not in version ${version.label}` }));
  if (uncited.length) throw new EvaluationError('clause_missing', 'Rules cite clauses that are not in the knowledgebase version.', uncited);

  const byKey = new Map();
  for (const pc of content.payComponents) {
    if (!byKey.has(pc.component_key)) byKey.set(pc.component_key, []);
    byKey.get(pc.component_key).push(pc);
  }
  const effectiveOn = (pc, date) => (!pc.effective_from || pc.effective_from <= date) && (!pc.effective_to || date < pc.effective_to);
  const latest = (list) => [...list].sort((a, b) => ((b.effective_from ?? '') > (a.effective_from ?? '') ? 1 : (b.effective_from ?? '') < (a.effective_from ?? '') ? -1 : 0))[0];
  function component(key, date, kinds) {
    const inEffect = (byKey.get(key) ?? []).filter((pc) => effectiveOn(pc, date));
    if (inEffect.length === 0) throw new EvaluationError('component_not_in_effect', `Pay component ${key} is not in effect on ${date} in version ${version.label}.`);
    const pc = latest(inEffect);
    if (!kinds.includes(pc.kind)) throw new EvaluationError('component_wrong_kind', `Pay component ${key} is a ${pc.kind}; expected ${kinds.join(' or ')}.`);
    return pc;
  }
  function percentage(pc) {
    if (pc.rate_basis !== 'percentage_of_rate') throw new EvaluationError('component_wrong_basis', `Pay component ${pc.component_key} is not a percentage of a rate.`);
    return dec(pc.percentage);
  }
  const ref = (pc) => ({ componentKey: pc.component_key, componentEffectiveFrom: pc.effective_from ?? null, componentClauseKey: pc.clause_key });

  // Ordinary hourly rate per date.
  const rateCache = new Map();
  function ordinaryRate(date) {
    if (rateCache.has(date)) return rateCache.get(date);
    const o = definition.ordinaryRate;
    const keys = new Set(content.payComponents
      .filter((pc) => pc.kind === 'minimum_rate' && pc.classification_key === employee.classificationKey && pc.rate_basis === o.basis && effectiveOn(pc, date))
      .map((pc) => pc.component_key));
    if (keys.size !== 1) {
      throw new EvaluationError(keys.size ? 'ordinary_rate_ambiguous' : 'ordinary_rate_missing',
        `Classification ${employee.classificationKey} has ${keys.size} minimum rates ${o.basis} in effect on ${date}; exactly one is needed.`);
    }
    const pc = component([...keys][0], date, ['minimum_rate']);
    const amount = dec(pc.amount);
    const rate = o.basis === 'per_hour' ? amount : divRound(amount, dec(o.divisor), o.rounding.places, o.rounding.mode);
    trace.push({
      step: 'ordinary_rate', date, ...ref(pc), basis: o.basis, amount: toPlain(amount),
      ...(o.basis === 'per_week' ? { divisor: o.divisor, rounding: o.rounding } : {}), hourlyRate: toPlain(rate),
    });
    const out = { rate, pc };
    rateCache.set(date, out);
    return out;
  }

  const loadingRule = definition.casualLoading && definition.casualLoading.employmentTypes.includes(type) ? definition.casualLoading : null;
  const forType = (list) => (list ?? []).filter((r) => r.employmentTypes.includes(type));
  // A family penalty (ADR-0023) applies only to classifications the family has a component for; it then uses that one.
  const familyKeys = new Map(); // rule id -> component key
  const penalties = forType(definition.penalties).filter((p) => {
    if (!p.componentFamily) return true;
    const keys = new Set(content.payComponents
      .filter((pc) => pc.component_key.startsWith(`${p.componentFamily}:`) && pc.classification_key === employee.classificationKey)
      .map((pc) => pc.component_key));
    if (keys.size > 1) {
      throw new EvaluationError('component_family_ambiguous', `Penalty ${p.id}: family ${p.componentFamily} has ${keys.size} components for classification ${employee.classificationKey}; at most one is allowed.`);
    }
    if (keys.size === 0) return false;
    familyKeys.set(p.id, [...keys][0]);
    return true;
  });
  // Penalties the rules do not express (ADR-0023): ordinary time on those days is refused, never paid at 100 %.
  const coversEmployee = (family) => content.payComponents.some((pc) => pc.component_key.startsWith(`${family}:`) && pc.classification_key === employee.classificationKey);
  const allNotModelled = forType(definition.notModelled);
  const notModelled = allNotModelled.filter((r) => coversEmployee(r.componentFamily));
  // Family rules (penalties and refusals) that state nothing for this classification. When a period carries
  // family rules but none covers the classification, the data does not say what the employee is paid then:
  // refuse rather than pay the ordinary rate (ADR-0024).
  const uncoveredFamilyPenalties = forType(definition.penalties).filter((p) => p.componentFamily && !familyKeys.has(p.id));
  const uncoveredNotModelled = allNotModelled.filter((r) => !notModelled.includes(r));
  if (familyKeys.size) trace.push({ step: 'penalty_families', classificationKey: employee.classificationKey, resolved: Object.fromEntries([...familyKeys].sort()) });
  const [overtimeRule] = forType(definition.overtime);
  const [minimumRule] = forType(definition.minimumEngagement);

  function timeLine({ shift, date, lineType, rule, pc, minutes, pct, clauseKey }) {
    const { rate } = ordinaryRate(date);
    const exact = mul(mul(fromInt(minutes), rate), pct);
    const amount = divRound(exact, mul(MINUTES_PER_HOUR, HUNDRED), places, mode);
    lines.push({
      shiftId: shift.id, date, type: lineType, ruleId: rule?.id ?? null, clauseKey, ...ref(pc),
      minutes, hours: toPlain(divRound(fromInt(minutes), MINUTES_PER_HOUR, 4, 'half_up')), hourlyRate: toPlain(rate), percentage: toPlain(pct),
      amount: toFixed(amount, places),
      formula: `${minutes} min ÷ 60 × ${toPlain(rate)} × ${toPlain(pct)}% = ${toPlain(divRound(exact, mul(MINUTES_PER_HOUR, HUNDRED), 10, 'down'))}…, rounded ${mode} to ${places} places`,
    });
    return amount;
  }
  function casualLine(shift, date, minutes, basedOn) {
    if (!loadingRule || minutes === 0) return;
    const pc = component(loadingRule.componentKey, date, ['loading']);
    timeLine({ shift, date, lineType: 'casual_loading', rule: loadingRule, pc, minutes, pct: percentage(pc), clauseKey: loadingRule.clauseKey });
    trace.push({ step: 'casual_loading', shiftId: shift.id, date, minutes, on: basedOn });
  }

  for (const shift of shifts) {
    // Worked intervals: the shift minus unpaid breaks.
    const work = [];
    let cursor = shift.start;
    for (const [bs, be] of shift.breaks) {
      if (bs > cursor) work.push([cursor, bs]);
      cursor = Math.max(cursor, be);
    }
    if (shift.end > cursor) work.push([cursor, shift.end]);
    const worked = work.reduce((n, [a, b]) => n + b - a, 0);
    const shiftDate = dateOf(shift.start);

    // Overtime split.
    const threshold = overtimeRule ? hoursToMinutes(overtimeRule.afterDailyHours) : Infinity;
    const ordinary = [];
    const overtime = [];
    let acc = 0;
    for (const [a, b] of work) {
      const room = Math.max(0, threshold - acc);
      if (b - a <= room) ordinary.push([a, b]);
      else {
        if (room > 0) ordinary.push([a, a + room]);
        overtime.push([a + room, b]);
      }
      acc += b - a;
    }
    const overtimeMinutes = overtime.reduce((n, [a, b]) => n + b - a, 0);
    trace.push({
      step: 'shift', shiftId: shift.id, start: `${shiftDate}T${timeOf(shift.start)}`, end: `${dateOf(shift.end)}T${timeOf(shift.end)}`,
      workedMinutes: worked, unpaidBreakMinutes: shift.end - shift.start - worked,
      ...(overtimeRule ? { overtimeRule: overtimeRule.id, overtimeAfterMinutes: threshold, overtimeMinutes } : {}),
    });

    // Ordinary minutes: split at midnight and at penalty windows.
    const buckets = new Map(); // `${date}|${ruleId}` -> { date, rule, minutes }
    for (const [a, b] of ordinary) {
      for (let s = a; s < b;) {
        const day = dayStart(s);
        const e = Math.min(b, day + 1440);
        const date = dateOf(day);
        const isHoliday = holidays.has(date);
        const dow = dowOf(date);
        const onDay = (r) => r.days.includes(dow) || (isHoliday && r.days.includes('public_holiday'));
        const gap = notModelled.find(onDay);
        if (gap) {
          throw new EvaluationError('rule_not_modelled', `Shift ${shift.id}: ${date} is covered by a penalty the rules do not express (${gap.id}, clause ${gap.clauseKey}): ${gap.reason}`);
        }
        const today = penalties.filter(onDay);
        const uncoveredToday = uncoveredFamilyPenalties.filter(onDay);
        const uncoveredGap = uncoveredNotModelled.find(onDay);
        const cuts = new Set([s, e]);
        for (const p of [...today, ...uncoveredToday]) for (const t of [day + minutesOf(p.from), day + minutesOf(p.to)]) if (t > s && t < e) cuts.add(t);
        const points = [...cuts].sort((x, y) => x - y);
        for (let i = 0; i < points.length - 1; i++) {
          const [x, y] = [points[i], points[i + 1]];
          const inWindow = (p) => day + minutesOf(p.from) <= x && y <= day + minutesOf(p.to);
          const matching = today.filter(inWindow);
          const missing = uncoveredToday.find(inWindow) ?? uncoveredGap;
          if (missing && !matching.some((p) => p.componentFamily)) {
            throw new EvaluationError('component_family_missing',
              `Shift ${shift.id}: on ${date} the award data states a penalty (${missing.id}, family ${missing.componentFamily}, clause ${missing.clauseKey}) for other classifications but none for ${employee.classificationKey}; the pay for this time cannot be determined from the data.`);
          }
          const rule = matching.sort((p, q) => q.priority - p.priority)[0] ?? null;
          const key = `${date}|${rule?.id ?? ''}`;
          const bucket = buckets.get(key) ?? { date, rule, minutes: 0 };
          bucket.minutes += y - x;
          buckets.set(key, bucket);
          trace.push({ step: 'segment', shiftId: shift.id, date, from: timeOf(x), to: y - day === 1440 ? '24:00' : timeOf(y), minutes: y - x, applies: rule?.id ?? 'ordinary', candidates: matching.map((p) => p.id).sort() });
        }
        s = e;
      }
    }
    for (const { date, rule, minutes } of buckets.values()) {
      if (!rule) {
        const { pc } = ordinaryRate(date);
        timeLine({ shift, date, lineType: 'ordinary', rule: null, pc, minutes, pct: HUNDRED, clauseKey: pc.clause_key });
        casualLine(shift, date, minutes, 'ordinary');
      } else {
        const pc = component(rule.componentKey ?? familyKeys.get(rule.id), date, ['penalty', 'loading']);
        timeLine({ shift, date, lineType: 'penalty', rule, pc, minutes, pct: percentage(pc), clauseKey: rule.clauseKey });
        if (rule.casualLoading === 'additional') casualLine(shift, date, minutes, rule.id);
      }
    }

    // Overtime tiers, in order, on the shift's start date.
    if (overtimeMinutes > 0) {
      let left = overtimeMinutes;
      for (const tier of overtimeRule.tiers) {
        if (left === 0) break;
        const take = tier.firstHours === undefined ? left : Math.min(left, hoursToMinutes(tier.firstHours));
        const pc = component(tier.componentKey, shiftDate, ['overtime', 'penalty']);
        timeLine({ shift, date: shiftDate, lineType: 'overtime', rule: overtimeRule, pc, minutes: take, pct: percentage(pc), clauseKey: overtimeRule.clauseKey });
        if (overtimeRule.casualLoading === 'additional') casualLine(shift, shiftDate, take, overtimeRule.id);
        left -= take;
      }
    }

    // Minimum engagement.
    if (minimumRule) {
      const minimum = hoursToMinutes(minimumRule.hours);
      if (worked < minimum) {
        const topUp = minimum - worked;
        const { pc } = ordinaryRate(shiftDate);
        timeLine({ shift, date: shiftDate, lineType: 'minimum_engagement', rule: minimumRule, pc, minutes: topUp, pct: HUNDRED, clauseKey: minimumRule.clauseKey });
        if (minimumRule.casualLoading === 'additional') casualLine(shift, shiftDate, topUp, minimumRule.id);
        trace.push({ step: 'minimum_engagement', shiftId: shift.id, rule: minimumRule.id, workedMinutes: worked, minimumMinutes: minimum, topUpMinutes: topUp });
      }
    }
    shift.workedMinutes = worked;
  }

  // Allowances.
  for (const rule of definition.allowances ?? []) {
    const claimed = shifts.filter((s) => s.claims.some((c) => c.code === rule.claim));
    const groups = new Map(); // grouping key -> { date, shifts }
    for (const s of claimed) {
      const date = dateOf(s.start);
      const pc = component(rule.componentKey, date, ['wage_allowance', 'expense_allowance']);
      const basis = pc.rate_basis;
      if (basis === 'as_stated') throw new EvaluationError('allowance_as_stated', `Allowance ${pc.component_key} has its basis only as wording ("${pc.conditions_text}"); a person must structure it before it can be applied.`);
      if (!['per_occasion', 'per_km', 'per_shift', 'per_hour', 'per_day', 'per_week'].includes(basis)) {
        throw new EvaluationError('allowance_basis_unsupported', `Allowance ${pc.component_key} is ${basis}, which the engine does not apply automatically.`);
      }
      const claims = s.claims.filter((c) => c.code === rule.claim);
      if (!['per_occasion', 'per_km'].includes(basis) && claims.some((c) => c.quantity !== undefined)) {
        throw new EvaluationError('claim_quantity_not_applicable', `Shift ${s.id}: a quantity cannot be claimed for ${pc.component_key}, which is paid ${basis}.`);
      }
      if (basis === 'per_km' && claims.some((c) => c.quantity === undefined)) {
        throw new EvaluationError('claim_quantity_required', `Shift ${s.id}: ${pc.component_key} is paid per km; the claim needs a quantity.`);
      }
      const groupKey = basis === 'per_day' ? date : basis === 'per_week' ? weekOf(date, definition.weekStartsOn) : s.id;
      const g = groups.get(groupKey) ?? { date, shift: s, claims: [], basis };
      g.claims.push(...claims);
      groups.set(groupKey, g);
    }
    for (const [groupKey, g] of groups) {
      const pc = component(rule.componentKey, g.date, ['wage_allowance', 'expense_allowance']);
      const unit = dec(pc.amount);
      let quantity;
      let amount;
      if (g.basis === 'per_hour') {
        quantity = divRound(fromInt(g.shift.workedMinutes), MINUTES_PER_HOUR, 4, 'half_up');
        amount = divRound(mul(fromInt(g.shift.workedMinutes), unit), MINUTES_PER_HOUR, places, mode);
      } else {
        quantity = ['per_occasion', 'per_km'].includes(g.basis) ? sum(g.claims.map((c) => dec(c.quantity ?? '1'))) : dec('1');
        amount = divRound(mul(quantity, unit), dec('1'), places, mode);
      }
      lines.push({
        shiftId: ['per_day', 'per_week'].includes(g.basis) ? null : g.shift.id,
        date: g.basis === 'per_week' ? groupKey : g.date, type: 'allowance', ruleId: rule.id, clauseKey: rule.clauseKey, ...ref(pc),
        basis: g.basis, quantity: toPlain(quantity), unitAmount: toPlain(unit), amount: toFixed(amount, places),
        formula: `${toPlain(quantity)} × ${toPlain(unit)} (${g.basis}), rounded ${mode} to ${places} places`,
      });
    }
  }

  // Totals: the sum of the rounded lines.
  const byType = {};
  let total = dec('0');
  for (const l of lines) {
    const a = dec(l.amount);
    total = add(total, a);
    byType[l.type] = toFixed(add(dec(byType[l.type] ?? '0'), a), places);
  }

  return {
    engine: ENGINE,
    currency: 'AUD',
    ruleSet: { id: ruleSet.id, label: ruleSet.label, definitionSha256: sha256(definition) },
    version: { id: version.id, label: version.label },
    contentSha256: sha256(content),
    inputSha256: sha256(input),
    employee: { classificationKey: employee.classificationKey, employmentType: type },
    lines,
    totals: { amount: toFixed(total, places), byType },
    trace,
  };
}
