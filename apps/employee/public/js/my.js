// AwardWise employee portal (Milestone 012, ADR-0027): helpers of its own.
// The shared kit (DOM building, API calls, forms, tables) is the employer
// portal's /portal/js/ui.js; nothing here renders markup from data.
import { api, badge, field, fmtDate, fmtTime, h, select, submitting, textarea } from '/portal/js/ui.js';

export const me = (path) => api('GET', `/api/v1/me${path}`).then((r) => r.data);
export const mePost = (path, body = {}) => api('POST', `/api/v1/me${path}`, body).then((r) => r.data);

export const SUBJECTS = [
  ['pay', 'My pay'], ['classification', 'My classification'], ['progression', 'Moving up a level'], ['entitlement', 'An entitlement (allowance, penalty, loading…)'], ['other', 'Something else'],
];
export const OUTCOMES = { agreed: 'Agreed', partly_agreed: 'Partly agreed', not_agreed: 'Not agreed' };
export const FIELD_LABELS = { given_name: 'Given name', family_name: 'Family name', preferred_name: 'Preferred name', contact_email: 'Contact email', other: 'Something else' };
export const TYPE = { full_time: 'Full time', part_time: 'Part time', casual: 'Casual' };
export const ENGAGEMENT = { ongoing: 'Ongoing', fixed_term: 'Fixed term', apprenticeship: 'Apprenticeship', traineeship: 'Traineeship' };
const DAYS = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun', public_holiday: 'Public holidays' };
const BASIS = { per_hour: 'an hour', per_week: 'a week', per_year: 'a year', per_day: 'a day', per_shift: 'a shift', per_occasion: 'each time', per_km: 'a km' };

export const days = (list) => list.map((d) => DAYS[d] ?? d).join(', ');
export const clause = (item) => h('span', { class: 'muted' }, `clause ${item.clauseKey}${item.clauseHeading ? ` (${item.clauseHeading})` : ''}`);

/** An amount as the award states it: "$25.00 an hour", "125% of the ordinary rate", or the award's own words. */
export function rate(item) {
  if (item.basis === 'percentage_of_rate') return `${Number(item.percentage)}% of the ordinary rate`;
  if (item.basis === 'as_stated') return item.conditions ?? 'as the award states';
  const amount = Number(item.amount).toLocaleString('en-AU', { style: 'currency', currency: 'AUD', minimumFractionDigits: 2, maximumFractionDigits: 4 });
  return `${amount} ${BASIS[item.basis] ?? item.basis.replace('per_', 'per ')}`;
}

export function linkStatusText(l) {
  switch (l.status) {
    case 'claimed': return 'Waiting for the employer to confirm it is you. Until then you see nothing of theirs, and they see nothing of yours.';
    case 'verified': return `Confirmed ${fmtTime(l.decidedAt)}.`;
    case 'rejected': return `Not confirmed: ${l.decisionNote}`;
    case 'withdrawn': return 'You withdrew this claim.';
    case 'ended': return l.closedByYou ? `You ended this link ${fmtTime(l.closedAt)}.` : `The employer ended this link: ${l.closeNote}`;
    default: return '';
  }
}

export const outcomeBadge = (d) => (d.status === 'resolved' ? badge(d.outcome, OUTCOMES[d.outcome]) : badge(d.status));

/**
 * The dispute form. `fixed` pins what the dispute is about (employment,
 * pay check, period); the person writes what is wrong and why.
 */
export function disputeForm(linkId, fixed = {}, onDone) {
  const form = h('form', { class: 'stack wide' },
    fixed.subject ? null : select('What is it about?', 'subject', SUBJECTS, { value: 'pay' }),
    fixed.assessmentId ? null : h('div', { class: 'grid' },
      field('Period from (optional)', 'periodStart', { type: 'date', value: fixed.periodStart ?? '' }),
      field('Period to (optional)', 'periodEnd', { type: 'date', value: fixed.periodEnd ?? '' })),
    textarea('What is wrong, and why do you think so?', 'statement', { required: true, maxlength: 4000, rows: 5 }),
    h('p', { class: 'muted' }, 'Your employer sees what you write and answers it. Be specific: dates, hours, what you were paid and what you expected. You can also share evidence with them from “Qualifications & evidence”.'),
    h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Raise the dispute')));
  form.addEventListener('submit', submitting(form, async (data) => {
    const d = await mePost(`/employment-links/${linkId}/disputes`, {
      subject: fixed.subject ?? data.subject, statement: data.statement,
      employmentId: fixed.employmentId ?? null, assessmentId: fixed.assessmentId ?? null,
      periodStart: fixed.periodStart ?? (data.periodStart || null), periodEnd: fixed.periodEnd ?? (data.periodEnd || null),
    });
    await onDone(d);
  }));
  return form;
}

export const period = (a) => `${fmtDate(a.periodStart)} – ${fmtDate(a.periodEnd)}`;
