/**
 * Classification candidates (Milestone 008, ADR-0018): a pure, deterministic
 * assessment of stated facts against an award's structured criteria (the
 * `classification` section of its rule set, ADR-0017).
 *
 *   generateCandidates({ criteria, version, content, facts }) → assessment
 *
 * Facts are structured and coded: duty codes and qualification codes from the
 * criteria's catalogues, and months of experience. A fact that is absent is
 * UNKNOWN (never assumed false); an empty list means "known: none".
 *
 * Each classification with criteria gets an outcome:
 *   meets          every requirement satisfied
 *   possible       none unsatisfied, at least one unknown (missing information)
 *   does_not_meet  at least one unsatisfied
 * with the satisfied, unsatisfied and unknown requirements and the clause each
 * cites. Ranking is an aid only: meets, then possible, then does_not_meet;
 * then higher level first. The assessment is `ambiguous` when more than one
 * classification meets the criteria, or none meets and more than one is
 * possible. Nothing here decides: a person confirms (ADR-0018).
 */
import { createHash } from 'node:crypto';

export const CANDIDATE_ENGINE = 'awardwise-classification/1.0.0';
const CODE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export class CandidateError extends Error {
  constructor(code, message, problems = []) {
    super(message);
    this.name = 'CandidateError';
    this.code = code;
    this.problems = problems;
  }
}

/** Validate facts against the catalogues. Returns normalised facts (sorted, deduplicated). */
export function normaliseFacts(facts, criteria) {
  const problems = [];
  const fail = (field, message) => problems.push({ field, message });
  if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) throw new CandidateError('facts_invalid', 'Facts must be an object.');
  for (const k of Object.keys(facts)) if (!['duties', 'qualifications', 'experienceMonths'].includes(k)) fail(k, 'is not a recognised fact');
  const codes = (field, catalogue) => {
    const v = facts[field];
    if (v === undefined || v === null) return undefined;
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && CODE.test(x))) return fail(field, 'must be a list of codes'), undefined;
    const known = new Set((criteria[catalogue] ?? []).map((x) => x.code));
    for (const x of v) if (!known.has(x)) fail(field, `${x} is not in the award's ${catalogue} catalogue`);
    return [...new Set(v)].sort();
  };
  const out = { duties: codes('duties', 'duties'), qualifications: codes('qualifications', 'qualifications') };
  const m = facts.experienceMonths;
  if (m !== undefined && m !== null) {
    if (!Number.isInteger(m) || m < 0 || m > 1200) fail('experienceMonths', 'must be a whole number of months from 0 to 1200');
    else out.experienceMonths = m;
  }
  if (problems.length) throw new CandidateError('facts_invalid', 'The facts are invalid.', problems);
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

function assess(requirement, facts) {
  switch (requirement.type) {
    case 'duties': {
      if (!facts.duties) return 'unknown';
      const have = new Set(facts.duties);
      return requirement.anyOf ? (requirement.anyOf.some((d) => have.has(d)) ? 'satisfied' : 'unsatisfied')
        : (requirement.allOf.every((d) => have.has(d)) ? 'satisfied' : 'unsatisfied');
    }
    case 'qualification':
      if (!facts.qualifications) return 'unknown';
      return requirement.anyOf.some((q) => facts.qualifications.includes(q)) ? 'satisfied' : 'unsatisfied';
    case 'experience':
      if (facts.experienceMonths === undefined) return 'unknown';
      return facts.experienceMonths >= requirement.minMonths ? 'satisfied' : 'unsatisfied';
    default:
      throw new CandidateError('criteria_invalid', `Unknown requirement type ${requirement.type}.`);
  }
}

function describe(requirement) {
  switch (requirement.type) {
    case 'duties': return `${requirement.anyOf ? 'any of' : 'all of'} duties: ${(requirement.anyOf ?? requirement.allOf).join(', ')}`;
    case 'qualification': return `a qualification: any of ${requirement.anyOf.join(', ')}`;
    case 'experience': return `at least ${requirement.minMonths} months' experience`;
    default: return requirement.type;
  }
}

const OUTCOME_ORDER = { meets: 0, possible: 1, does_not_meet: 2 };

/**
 * @param {{ criteria: object, version: { id, label }, ruleSet: { id, label }, content: { clauses: object[], classifications: object[] }, facts: object }} args
 */
export function generateCandidates({ criteria, version, ruleSet, content, facts }) {
  if (!criteria || !Array.isArray(criteria.criteria) || criteria.criteria.length === 0) {
    throw new CandidateError('no_criteria', `Rule set ${ruleSet.label} records no classification criteria for this award.`);
  }
  const normalised = normaliseFacts(facts, criteria);
  const clauses = new Set(content.clauses.map((c) => c.clause_key));
  const classes = new Map(content.classifications.map((c) => [c.classification_key, c]));

  const uncited = [];
  for (const cr of criteria.criteria) {
    if (!classes.has(cr.classificationKey)) uncited.push({ field: cr.classificationKey, message: `is not a classification of version ${version.label}` });
    for (const key of [cr.clauseKey, ...cr.requirements.map((r) => r.clauseKey).filter(Boolean)]) {
      if (!clauses.has(key)) uncited.push({ field: cr.classificationKey, message: `cites clause ${key}, which is not in version ${version.label}` });
    }
  }
  for (const d of criteria.duties ?? []) if (!clauses.has(d.clauseKey)) uncited.push({ field: `duty ${d.code}`, message: `cites clause ${d.clauseKey}, which is not in version ${version.label}` });
  if (uncited.length) throw new CandidateError('criteria_mismatch', 'The classification criteria do not match the knowledgebase version.', uncited);

  const candidates = criteria.criteria.map((cr) => {
    const cls = classes.get(cr.classificationKey);
    const results = { satisfied: [], unsatisfied: [], unknown: [] };
    for (const r of cr.requirements) {
      results[assess(r, normalised)].push({ id: r.id, requirement: describe(r), clauseKey: r.clauseKey ?? cr.clauseKey });
    }
    const outcome = results.unsatisfied.length ? 'does_not_meet' : results.unknown.length ? 'possible' : 'meets';
    return {
      classificationKey: cr.classificationKey, title: cls.title, levelOrdinal: cls.level_ordinal ?? null, clauseKey: cr.clauseKey,
      outcome, satisfied: results.satisfied, unsatisfied: results.unsatisfied, unknown: results.unknown,
      score: `${results.satisfied.length}/${cr.requirements.length}`,
    };
  }).sort((a, b) => OUTCOME_ORDER[a.outcome] - OUTCOME_ORDER[b.outcome]
    || (b.levelOrdinal ?? -1) - (a.levelOrdinal ?? -1)
    || (a.classificationKey < b.classificationKey ? -1 : 1));

  const meets = candidates.filter((c) => c.outcome === 'meets').length;
  const possible = candidates.filter((c) => c.outcome === 'possible').length;
  const assessed = new Set(criteria.criteria.map((c) => c.classificationKey));
  const notAssessed = content.classifications.map((c) => c.classification_key).filter((k) => !assessed.has(k)).sort();
  const missingFacts = ['duties', 'qualifications', 'experienceMonths'].filter((k) => normalised[k] === undefined);

  const notes = [];
  if (meets > 1) notes.push(`${meets} classifications meet the criteria. A person must decide which applies (usually by the employee's principal duties).`);
  if (meets === 0 && possible > 0) notes.push(`No classification is fully met; ${possible} could be with the missing information (${missingFacts.join(', ') || 'see unknown requirements'}).`);
  if (meets === 0 && possible === 0) notes.push('No classification meets the recorded criteria with these facts.');
  if (notAssessed.length) notes.push(`${notAssessed.length} classification(s) have no recorded criteria and were not assessed.`);

  const result = {
    engine: CANDIDATE_ENGINE,
    ruleSet: { id: ruleSet.id, label: ruleSet.label },
    version: { id: version.id, label: version.label },
    facts: normalised,
    candidates,
    ambiguous: meets > 1 || (meets === 0 && possible > 1),
    missingFacts,
    notAssessed,
    notes,
  };
  result.sha256 = createHash('sha256').update(JSON.stringify(result)).digest('hex');
  return result;
}
