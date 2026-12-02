/**
 * Progression eligibility (Milestone 010, ADR-0021). Pure and deterministic.
 *
 *   evaluateProgression({ progression, version, ruleSet, content, current, employmentStart, asAt, reviews, sharedQualifications })
 *
 * For each path out of the employee's current classification, every
 * requirement is satisfied, unsatisfied or unknown, with the clause it comes
 * from and the evidence it rests on:
 *   service_at_level       months in the current classification (from the
 *                          confirmed decision's effective date)
 *   service_with_employer  months since the employment started
 *   qualification          a matching coded qualification the employee shared
 *                          with the employer, ACCEPTED in an evidence review
 *   competency             satisfied only by an accepted employer review
 * Absent evidence is unknown, never unsatisfied: only a review that rejects
 * makes a qualification or competency unsatisfied.
 *
 * An estimated date is given only when it is determinable: every requirement
 * that is not time-based is satisfied, so the date is when the last time
 * requirement is met. Otherwise there is no date, and the reason is stated.
 *
 * No invented requirements: a path or requirement whose clause is not in the
 * knowledgebase version is refused, as is a path between classifications the
 * version does not have.
 */
import { createHash } from 'node:crypto';

export const PROGRESSION_ENGINE = 'awardwise-progression/1.0.0';
const TIME = new Set(['service_at_level', 'service_with_employer']);

export class ProgressionError extends Error {
  constructor(code, message, problems = []) {
    super(message);
    this.name = 'ProgressionError';
    this.code = code;
    this.problems = problems;
  }
}

export function monthsBetween(from, to) {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  return Math.max(0, (ty - fy) * 12 + (tm - fm) - (td < fd ? 1 : 0));
}
export function addMonths(date, months) {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/** The review that counts for a requirement: the latest. */
function latestReview(reviews, pathId, requirementId) {
  return reviews
    .filter((r) => r.pathId === pathId && r.requirementId === requirementId)
    .sort((a, b) => (a.reviewedAt < b.reviewedAt ? 1 : a.reviewedAt > b.reviewedAt ? -1 : a.id < b.id ? 1 : -1))[0] ?? null;
}

function assessRequirement(path, r, ctx) {
  const base = { id: r.id, type: r.type, clauseKey: r.clauseKey };
  if (TIME.has(r.type)) {
    const from = r.type === 'service_at_level' ? ctx.current.since : ctx.employmentStart;
    const months = monthsBetween(from, ctx.asAt);
    const due = addMonths(from, r.minMonths);
    return {
      ...base, requirement: `${r.minMonths} months ${r.type === 'service_at_level' ? 'in the current classification' : 'with the employer'}`,
      status: months >= r.minMonths ? 'satisfied' : 'unsatisfied', dueDate: due,
      evidence: [{ kind: r.type === 'service_at_level' ? 'classification_decision' : 'employment', since: from, months }],
      explanation: months >= r.minMonths ? `${months} months since ${from}.` : `${months} months since ${from}; met on ${due}.`,
    };
  }
  const review = latestReview(ctx.reviews, path.id, r.id);
  const reviewed = review ? [{ kind: 'review', id: review.id, outcome: review.outcome, reviewedAt: review.reviewedAt, evidenceShareId: review.evidenceShareId ?? null }] : [];
  if (r.type === 'competency') {
    const status = review?.outcome === 'accepted' ? 'satisfied' : review?.outcome === 'rejected' ? 'unsatisfied' : 'unknown';
    return {
      ...base, requirement: r.description, status, dueDate: null, evidence: reviewed,
      explanation: status === 'satisfied' ? 'Accepted in an employer review.' : status === 'unsatisfied' ? 'Not accepted in the latest employer review.'
        : review ? 'The latest review asked for more information.' : 'Not yet assessed by the employer.',
    };
  }
  // qualification
  const shared = ctx.sharedQualifications.filter((q) => r.anyOf.includes(q.code));
  const evidence = [...shared.map((q) => ({ kind: 'shared_qualification', code: q.code, shareId: q.shareId })), ...reviewed];
  let status = 'unknown';
  let explanation;
  if (review?.outcome === 'accepted') { status = 'satisfied'; explanation = 'A matching qualification was accepted in an employer review.'; }
  else if (review?.outcome === 'rejected' && shared.every((q) => q.shareId === review.evidenceShareId)) { status = 'unsatisfied'; explanation = 'The shared evidence was not accepted in the latest review.'; }
  else if (shared.length) explanation = 'Matching evidence has been shared and is awaiting the employer\'s review.';
  else explanation = 'No matching qualification has been shared with the employer.';
  return { ...base, requirement: `a qualification: any of ${r.anyOf.join(', ')}`, status, dueDate: null, evidence, explanation };
}

export function evaluateProgression({ progression, version, ruleSet, content, current, employmentStart, asAt, reviews = [], sharedQualifications = [] }) {
  if (!progression?.paths?.length) throw new ProgressionError('no_progression', `Rule set ${ruleSet.label} records no progression for this award.`);
  const clauses = new Set(content.clauses.map((c) => c.clause_key));
  const classes = new Map(content.classifications.map((c) => [c.classification_key, c]));
  const problems = [];
  for (const p of progression.paths) {
    for (const key of [p.from, p.to]) if (!classes.has(key)) problems.push({ field: p.id, message: `${key} is not a classification of version ${version.label}` });
    for (const clause of [p.clauseKey, ...p.requirements.map((r) => r.clauseKey)]) {
      if (!clauses.has(clause)) problems.push({ field: p.id, message: `cites clause ${clause}, which is not in version ${version.label}` });
    }
  }
  if (problems.length) throw new ProgressionError('criteria_mismatch', 'The progression rules do not match the knowledgebase version (no requirement may be invented).', problems);
  if (!classes.has(current.classificationKey)) throw new ProgressionError('classification_unknown', `${current.classificationKey} is not a classification of version ${version.label}.`);

  const ctx = { current, employmentStart, asAt, reviews, sharedQualifications };
  const paths = progression.paths.filter((p) => p.from === current.classificationKey).map((p) => {
    const requirements = p.requirements.map((r) => assessRequirement(p, r, ctx));
    const nonTime = requirements.filter((r) => !TIME.has(r.type));
    const time = requirements.filter((r) => TIME.has(r.type));
    let status;
    if (requirements.every((r) => r.status === 'satisfied')) status = 'eligible';
    else if (requirements.some((r) => r.status === 'unsatisfied' && !TIME.has(r.type))) status = 'not_eligible';
    else if (requirements.some((r) => r.status === 'unknown')) status = 'unknown';
    else status = 'not_yet';
    let estimatedDate = null;
    let estimate;
    if (status === 'eligible') estimate = 'Every requirement is met now.';
    else if (status === 'not_yet' && nonTime.every((r) => r.status === 'satisfied') && time.length) {
      estimatedDate = time.map((r) => r.dueDate).sort().at(-1);
      estimate = `Every other requirement is met; the time requirements are met on ${estimatedDate}, if the employment continues in this classification.`;
    } else {
      const open = nonTime.filter((r) => r.status !== 'satisfied').map((r) => r.id);
      estimate = `No date can be estimated: ${open.length ? `${open.join(', ')} ${open.length === 1 ? 'is' : 'are'} not met or not yet known` : 'a requirement is not met'}.`;
    }
    return {
      pathId: p.id, from: p.from, to: p.to, toTitle: classes.get(p.to).title, clauseKey: p.clauseKey,
      status, estimatedDate, estimate, requirements,
    };
  });
  const result = {
    engine: PROGRESSION_ENGINE, asAt,
    ruleSet: { id: ruleSet.id, label: ruleSet.label }, version: { id: version.id, label: version.version_label ?? version.label },
    current: { classificationKey: current.classificationKey, title: classes.get(current.classificationKey).title, since: current.since },
    paths,
    notes: paths.length ? [] : [`The award records no progression out of ${classes.get(current.classificationKey).title}.`],
  };
  result.sha256 = createHash('sha256').update(JSON.stringify(result)).digest('hex');
  return result;
}
