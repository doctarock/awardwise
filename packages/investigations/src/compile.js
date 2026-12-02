/**
 * Case compilers (ADR-0019): AwardWise data → an Evidence Desk case
 * ({ scenario, evidence }, the format of `npm run investigate`).
 *
 * Pure and deterministic. Every fact in a record is computed here from
 * AwardWise's own data (published versions, draft extractions, classification
 * decisions and assessments); the investigation service weighs the facts with
 * the fact rules below and records how each conclusion rests on them.
 *
 * Data minimisation: no names, emails or record contents leave AwardWise. The
 * employment is referred to by an opaque reference; the question names only
 * the award, the classification and dates.
 *
 * Two kinds:
 *   award_change  What changes for this employment's classification in a new
 *                 award version, published or still a draft extracted from the
 *                 FWC (a prediction before publication)?
 *   progression   Is the employee due to move classification, now or when an
 *                 experience threshold is reached?
 */
import { createHash } from 'node:crypto';
import { canonicalDecimal, compareDecimal } from '#ingest/decimal.js';

export const CASE_FORMAT = 'awardwise.investigation-case/1';
const SOURCES = {
  knowledgebase: { name: 'AwardWise knowledgebase (published, four-eyes reviewed)', reliability: 0.95 },
  fwc_extraction: { name: 'FWC MAPD data extracted by AwardWise (not yet reviewed)', reliability: 0.8 },
  classification: { name: 'Classification decision recorded by the employer', reliability: 0.9 },
  assessment: { name: 'AwardWise classification assessment (deterministic; future dates are projections)', reliability: 0.85 },
};

const short = (id) => createHash('sha256').update(String(id)).digest('hex').slice(0, 10);
export const caseRef = (kind, employmentId, subject) => `AW-${kind === 'award_change' ? 'AC' : 'PR'}-${short(`${employmentId}|${subject}`)}`;
const midnight = (date) => `${date}T00:00:00Z`;

function stagesFor(records) {
  const times = [...new Set(records.map((r) => r.observedAt))].sort();
  return times.map((asOf, i) => ({ id: `s${i + 1}`, label: `Evidence as at ${asOf.slice(0, 10)}`, asOf, description: '' }));
}

function record(caseId, { id, system, observedAt, content, facts, supersedes = [], ref }) {
  return {
    id, caseId, source: { system, name: SOURCES[system].name }, observedAt, content, facts,
    provenance: { systemOfRecord: 'AwardWise', recordRef: ref, author: 'awardwise', supersedes },
  };
}

// ------------------------------------------------------------ award change

/** Components that apply to a classification: its own, and those for everyone. */
const forClassification = (components, key) => components.filter((c) => c.classification_key === key || c.classification_key === null);
const valueOf = (c) => (c.amount !== null && c.amount !== undefined ? `$${canonicalDecimal(c.amount)} ${c.rate_basis}` : `${canonicalDecimal(c.percentage)}%`);

/**
 * Compare a classification's components between the current version and a
 * new one. Facts: rate.direction (increase | same | decrease | mixed),
 * terms.other (changed | unchanged), classification.status (present | removed).
 */
export function compareForClassification(current, next, classificationKey) {
  const present = next.classifications.some((c) => c.classification_key === classificationKey);
  if (!present) return { facts: { 'classification.status': 'removed' }, rate: null, changes: [] };
  const index = (list) => new Map(list.map((c) => [`${c.component_key}@${c.effective_from ?? ''}`, c]));
  const a = index(forClassification(current.payComponents, classificationKey));
  const b = index(forClassification(next.payComponents, classificationKey));
  const directions = [];
  const changes = [];
  let otherChanged = false;
  let rate = null;
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(key);
    const y = b.get(key);
    const isRate = (x ?? y).kind === 'minimum_rate';
    if (!x || !y) {
      if (isRate) directions.push(x ? 'removed' : 'added');
      else otherChanged = true;
      changes.push(`${(x ?? y).component_key} ${x ? 'removed' : 'added'}`);
      continue;
    }
    const field = x.amount !== null && x.amount !== undefined ? 'amount' : 'percentage';
    const cmp = x.rate_basis === y.rate_basis && (y[field] !== null && y[field] !== undefined) ? compareDecimal(y[field], x[field]) : null;
    if (cmp === 0) continue;
    changes.push(`${x.component_key}: ${valueOf(x)} → ${valueOf(y)}`);
    if (isRate) {
      directions.push(cmp === null ? 'changed' : cmp > 0 ? 'increase' : 'decrease');
      if (!rate || x.rate_basis === 'per_week') rate = { from: valueOf(x), to: valueOf(y) };
    } else otherChanged = true;
  }
  const unique = [...new Set(directions)];
  const direction = unique.length === 0 ? 'same' : unique.length === 1 && ['increase', 'decrease'].includes(unique[0]) ? unique[0] : 'mixed';
  return {
    facts: { 'classification.status': 'present', 'rate.direction': direction, 'terms.other': otherChanged ? 'changed' : 'unchanged' },
    rate, changes: changes.sort(),
  };
}

/**
 * @param {{
 *   employmentId: string,
 *   classification: { key: string, title: string },
 *   instrument: { code: string, title: string },
 *   current: { version: { id, label, effectiveFrom }, content: { classifications, payComponents } },
 *   observations: Array<{ type: 'published_version'|'draft_extraction', id: string, label: string, effectiveFrom: string,
 *                         observedAt: string, content: { classifications, payComponents }, supersedes?: string[] }>,
 * }} args
 * @returns {{ input: { scenario, evidence }, references: Record<string, { type: string, id: string }> }}
 */
export function compileAwardChange({ employmentId, classification, instrument, current, observations }) {
  if (observations.length === 0) throw new Error('An award change case needs at least one new version or extraction.');
  const target = [...observations].sort((x, y) => (x.effectiveFrom < y.effectiveFrom ? -1 : x.effectiveFrom > y.effectiveFrom ? 1 : 0)).at(-1).effectiveFrom;
  const caseId = caseRef('award_change', employmentId, `${instrument.code}|${target}`);
  const references = {};
  const records = [];
  let rate = null;
  for (const o of [...observations].sort((x, y) => (x.observedAt < y.observedAt ? -1 : 1))) {
    const cmp = compareForClassification(current.content, o.content, classification.key);
    if (cmp.rate) rate = cmp.rate;
    const id = `${o.type === 'published_version' ? 'KB' : 'EX'}-${short(o.id)}`;
    references[id] = { type: o.type, id: o.id };
    const what = o.type === 'published_version' ? `Published version "${o.label}"` : `Draft extracted from the FWC ("${o.label}", not yet reviewed)`;
    const detail = cmp.facts['classification.status'] === 'removed'
      ? `${classification.title} is not a classification in it.`
      : cmp.changes.length ? `Changes for ${classification.title}: ${cmp.changes.slice(0, 20).join('; ')}${cmp.changes.length > 20 ? `; and ${cmp.changes.length - 20} more` : ''}.` : `No change for ${classification.title}.`;
    records.push(record(caseId, {
      id, system: o.type === 'published_version' ? 'knowledgebase' : 'fwc_extraction', observedAt: o.observedAt, ref: o.id,
      content: `${what} of ${instrument.code}, effective ${o.effectiveFrom}, compared with the version in effect ("${current.version.label}", from ${current.version.effectiveFrom}). ${detail}`,
      facts: cmp.facts,
      // A record replaces an earlier one it names only where they disagree. Where
      // they agree (a reviewed publication of the same FWC data), both count:
      // independent agreement, which Evidence Desk treats as corroboration.
      supersedes: (o.supersedes ?? []).map((s) => `${s.startsWith('ex:') ? 'EX' : 'KB'}-${short(s.slice(3))}`)
        .filter((s) => records.some((r) => r.id === s && JSON.stringify(r.facts) !== JSON.stringify(cmp.facts))),
    }));
  }
  const cls = classification.title;
  const scenario = {
    id: `awardwise-${caseId.toLowerCase()}`, caseId,
    title: `${instrument.code}: what changes for ${cls} from ${target}?`,
    question: `An employment is classified ${cls} under ${instrument.title} (${instrument.code}). A new version takes effect on ${target}. What changes for this employment?`,
    sources: Object.fromEntries(['knowledgebase', 'fwc_extraction'].map((k) => [k, SOURCES[k]])),
    hypotheses: [
      { key: 'H-RATE-UP', statement: `The minimum rate for ${cls} rises from ${target}${rate ? ` (${rate.from} → ${rate.to})` : ''}.`, prior: 0.35, rules: [
        { fact: 'rate.direction', equals: 'increase', direction: 'supports' },
        { fact: 'rate.direction', equals: 'same', direction: 'contradicts', decisive: true },
        { fact: 'rate.direction', equals: 'decrease', direction: 'contradicts', decisive: true },
        { fact: 'classification.status', equals: 'removed', direction: 'contradicts', decisive: true }] },
      { key: 'H-NO-CHANGE', statement: `Nothing changes for ${cls} from ${target}.`, prior: 0.3, rules: [
        { fact: 'rate.direction', equals: 'same', direction: 'supports' },
        { fact: 'terms.other', equals: 'unchanged', direction: 'supports' },
        { fact: 'rate.direction', equals: 'increase', direction: 'contradicts', decisive: true },
        { fact: 'rate.direction', equals: 'decrease', direction: 'contradicts', decisive: true },
        { fact: 'terms.other', equals: 'changed', direction: 'contradicts', decisive: true },
        { fact: 'classification.status', equals: 'removed', direction: 'contradicts', decisive: true }] },
      { key: 'H-OTHER-TERMS', statement: `The minimum rate for ${cls} stays the same from ${target}, but other terms that apply to it (allowances, penalties or loadings) change.`, prior: 0.2, rules: [
        { fact: 'terms.other', equals: 'changed', direction: 'supports' },
        { fact: 'rate.direction', equals: 'same', direction: 'supports' },
        { fact: 'rate.direction', equals: 'increase', direction: 'contradicts', decisive: true },
        { fact: 'terms.other', equals: 'unchanged', direction: 'contradicts', decisive: true },
        { fact: 'classification.status', equals: 'removed', direction: 'contradicts', decisive: true }] },
      { key: 'H-RECLASSIFY', statement: `${cls} is not in the version from ${target}: the employment's classification must be reviewed.`, prior: 0.15, rules: [
        { fact: 'classification.status', equals: 'removed', direction: 'supports' },
        { fact: 'classification.status', equals: 'present', direction: 'contradicts', decisive: true }] },
    ],
    questions: [],
    stages: stagesFor(records),
  };
  return { input: { scenario, evidence: { caseId, records } }, references };
}

// ------------------------------------------------------------ progression

const monthsBetween = (from, to) => {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  return Math.max(0, (ty - fy) * 12 + (tm - fm) - (td < fd ? 1 : 0));
};
const addMonths = (date, months) => {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
};

/**
 * @param {{
 *   employmentId: string, employmentStart: string, asAt: string,
 *   instrument: { code, title },
 *   decision: { id, decidedAt: string, classificationKey: string, title: string, snapshotOutcome: string },
 *   assess: (facts) => { candidates: Array<{ classificationKey, title, levelOrdinal, outcome, unsatisfied: Array<{ id, requirement }> }> },
 *   criteria: { criteria: Array<{ classificationKey, requirements: Array<{ id, type, minMonths? }> }> },
 *   facts: { duties?, qualifications? },
 * }} args
 */
export function compileProgression({ employmentId, employmentStart, asAt, instrument, decision, assess, criteria, facts }) {
  const caseId = caseRef('progression', employmentId, `${instrument.code}|${decision.id}`);
  const months = monthsBetween(employmentStart, asAt);
  const now = assess({ ...facts, experienceMonths: months });
  const current = now.candidates.find((c) => c.classificationKey === decision.classificationKey);
  const currentLevel = current?.levelOrdinal ?? -1;
  const higher = now.candidates.filter((c) => (c.levelOrdinal ?? -1) > currentLevel).slice(0, 4);

  // When would experience alone bring a higher classification within reach?
  const projections = {};
  for (const c of higher) {
    if (c.outcome !== 'does_not_meet') continue;
    const reqs = criteria.criteria.find((x) => x.classificationKey === c.classificationKey)?.requirements ?? [];
    const failing = c.unsatisfied.map((u) => reqs.find((r) => r.id === u.id));
    if (failing.length && failing.every((r) => r?.type === 'experience')) {
      const needed = Math.max(...failing.map((r) => r.minMonths));
      projections[c.classificationKey] = addMonths(employmentStart, needed);
    }
  }

  const references = {};
  const decisionId = `CD-${short(decision.id)}`;
  references[decisionId] = { type: 'classification_decision', id: decision.id };
  const records = [record(caseId, {
    id: decisionId, system: 'classification', observedAt: decision.decidedAt, ref: decision.id,
    content: `The employer confirmed ${decision.title} on ${decision.decidedAt.slice(0, 10)}; at that time it was assessed as "${decision.snapshotOutcome}".`,
    facts: { [`criteria.${decision.classificationKey}`]: decision.snapshotOutcome },
  })];
  // The assessment now, then a projection at each date experience alone brings
  // a higher classification within reach (at most three). Every assessment
  // restates every criterion, so a later one makes the earlier out of date.
  const dates = [asAt, ...[...new Set(Object.values(projections))].sort().slice(0, 3)];
  for (const date of dates) {
    const m = monthsBetween(employmentStart, date);
    const a = date === asAt ? now : assess({ ...facts, experienceMonths: m });
    const id = `AS-${short(`${decision.id}|${date}`)}`;
    references[id] = { type: date === asAt ? 'assessment' : 'projection', id: `${decision.id}@${date}` };
    records.push(record(caseId, {
      id, system: 'assessment', observedAt: midnight(date), ref: `${decision.id}@${date}`,
      content: `${date === asAt ? 'Assessment' : 'PROJECTION (a future date, assuming the recorded duties and qualifications stay the same)'} on ${date}, with ${m} months' experience since ${employmentStart}: ${a.candidates.map((c) => `${c.title} ${c.outcome.replace(/_/g, ' ')}`).join('; ')}.`,
      facts: Object.fromEntries(a.candidates.map((c) => [`criteria.${c.classificationKey}`, c.outcome])),
    }));
  }
  const ck = decision.classificationKey;
  const hypotheses = [
    { key: 'H-STAYS', statement: `${decision.title} remains the right classification.`, prior: 0.5, rules: [
      { fact: `criteria.${ck}`, equals: 'meets', direction: 'supports' },
      { fact: `criteria.${ck}`, equals: 'does_not_meet', direction: 'contradicts' },
      ...higher.map((c) => ({ fact: `criteria.${c.classificationKey}`, equals: 'meets', direction: 'contradicts', decisive: true })),
    ] },
    ...higher.map((c) => ({
      key: `H-MOVES-${short(c.classificationKey).toUpperCase()}`,
      statement: `The employee is due to move to ${c.title}${projections[c.classificationKey] ? ` (from ${projections[c.classificationKey]}, by experience, if the recorded duties and qualifications stay the same)` : ''}.`,
      prior: 0.25,
      rules: [
        { fact: `criteria.${c.classificationKey}`, equals: 'meets', direction: 'supports' },
        { fact: `criteria.${c.classificationKey}`, equals: 'does_not_meet', direction: 'contradicts', decisive: true },
      ],
    })),
  ];
  const scenario = {
    id: `awardwise-${caseId.toLowerCase()}`, caseId,
    title: `${instrument.code}: is ${decision.title} still the right classification?`,
    question: `An employment under ${instrument.title} (${instrument.code}) was classified ${decision.title}. Is the employee due to move classification, as at ${asAt} or as their experience grows?`,
    sources: Object.fromEntries(['classification', 'assessment'].map((k) => [k, SOURCES[k]])),
    hypotheses,
    questions: [],
    stages: stagesFor(records),
  };
  return { input: { scenario, evidence: { caseId, records } }, references, projections };
}
