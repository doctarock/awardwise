// Pay checks the employer shared (ADR-0027): read-only, with the hours and pay
// the employer recorded, AwardWise's calculation, the findings and how each
// is being put right. Wording follows ADR-0020: never "breach" or "underpaid".
import { badge, category, CATEGORY, facts, flashAfter, fmtDate, fmtTime, h, money, pageHead, section, show, table, unreviewedNote } from '/portal/js/ui.js';
import { disputeForm, me, period } from '../my.js';

const PAY = { ordinary: 'Ordinary hours', penalty: 'Penalty rates', overtime: 'Overtime', casual_loading: 'Casual loading', minimum_engagement: 'Minimum engagement', allowance: 'Allowances', unitemised: 'Not itemised' };
const REMEDIATION = { open: 'Your employer is looking into it', in_progress: 'Being put right', resolved: 'Put right', dismissed: 'Closed without payment' };

export async function payListView() {
  const list = await me('/assessments');
  show(
    pageHead('Pay checks'),
    section(null,
      h('p', { class: 'muted' }, 'A pay check compares what you were paid for a pay period with the minimum under your award, calculated by AwardWise from the hours your employer recorded. You see the ones your employer chose to share.'),
      table([
        { label: 'Pay period', render: (a) => h('a', { href: `#/pay/${a.id}` }, period(a)) },
        { label: 'Employer', render: (a) => a.organisationName },
        { label: 'Result', render: (a) => category(a.overall) },
        { label: 'Paid', num: true, render: (a) => money(a.paidTotal) },
        { label: 'Minimum', num: true, render: (a) => money(a.expectedTotal) },
        { label: '', render: (a) => (a.status === 'superseded' ? badge('superseded', 'replaced') : null) },
      ], list, 'No employer has shared a pay check with you yet.')),
  );
}

export async function payView(id) {
  const a = await me(`/assessments/${id}`);
  const employments = await me('/employments');
  const employment = employments.find((e) => e.id === a.employmentId);
  const lines = a.calculation?.lines ?? [];
  show(
    pageHead(`Pay period ${period(a)}`, h('a', { class: 'button secondary', href: '#/pay' }, 'Pay checks')),
    section(null,
      h('p', { class: 'result' }, category(a.overall)),
      facts([
        ['Employer', a.organisationName],
        ['Minimum calculated', money(a.expectedTotal)], ['Paid', money(a.paidTotal)], ['Difference', money(a.difference)],
        ['Status', a.status === 'superseded' ? [badge('superseded', 'replaced'), ' by ', h('a', { href: `#/pay/${a.supersededById}` }, 'a later check')] : badge('current')],
        a.supersedesId ? ['Replaces', h('a', { href: `#/pay/${a.supersedesId}` }, 'an earlier check')] : null,
        ['Checked', fmtTime(a.assessedAt)], ['Shared with you', fmtTime(a.sharedAt)],
      ]),
      unreviewedNote(a.kbReviewStatus),
      a.ruleSetReviewStatus === 'unreviewed' ? h('p', { class: 'notice' }, 'The rules used were generated from the award data and have not yet been reviewed by AwardWise staff.') : null,
      h('p', { class: 'muted' }, 'The result depends on the hours and pay your employer recorded. Check them below: if they are wrong, the result is too.')),
    section('Findings', h('ul', { class: 'findings' }, a.findings.map((f) => h('li', { class: f.category },
      h('div', {}, badge(f.category, CATEGORY[f.category]), ' ', h('strong', {}, f.title)),
      h('p', {}, f.detail),
      f.amount ? h('p', { class: 'muted' }, `Amount: ${money(f.amount)}`) : null,
      f.remediation ? h('p', {}, badge(f.remediation.status), ' ', REMEDIATION[f.remediation.status] ?? f.remediation.status,
        f.remediation.amount ? ` (${money(f.remediation.amount)})` : '', f.remediation.closedAt ? `, ${fmtDate(f.remediation.closedAt)}` : '') : null)))),
    a.comparisons.length ? section('By kind of pay', table([
      { label: 'Kind', render: (c) => PAY[c.category] ?? c.category },
      { label: 'Minimum', num: true, render: (c) => money(c.expected) },
      { label: 'Paid', num: true, render: (c) => money(c.paid) },
      { label: 'Difference', num: true, render: (c) => h('span', { class: c.short ? 'status-bad' : '' }, money(c.difference)) },
    ], a.comparisons)) : null,
    section('What your employer recorded',
      h('h3', {}, 'Hours'),
      table([
        { label: 'Start', render: (s) => s.start.replace('T', ' ') }, { label: 'End', render: (s) => s.end.replace('T', ' ') },
        { label: 'Unpaid breaks', render: (s) => (s.breaks ?? []).map((b) => `${b.start.slice(11)}–${b.end.slice(11)}`).join(', ') || '—' },
      ], a.shifts, 'No hours recorded.'),
      h('h3', {}, 'Pay'),
      table([{ label: 'Kind', render: (p) => PAY[p.category] ?? p.category }, { label: 'Amount', num: true, render: (p) => money(p.amount) }, { label: 'Description', render: (p) => p.description ?? '' }], a.payItems, 'No pay recorded.')),
    lines.length ? section('How the minimum was calculated', h('p', { class: 'muted' }, `${a.calculation.version.label}; rules ${a.calculation.ruleSet.label}.`), table([
      { label: 'Date', render: (l) => l.date ?? '' }, { label: 'What', render: (l) => (PAY[l.type] ?? l.type).toLowerCase() }, { label: 'Clause', render: (l) => l.clauseKey ?? '' },
      { label: 'Detail', render: (l) => (l.hours ? `${l.hours} h at $${l.hourlyRate}${l.percentage && l.percentage !== '100' ? ` × ${l.percentage}%` : ''}` : l.quantity ? `${l.quantity} × $${l.unitAmount}` : '') },
      { label: 'Amount', num: true, render: (l) => money(l.amount) },
    ], lines)) : null,
    a.refusal ? section('Why no minimum could be calculated', h('p', {}, a.refusal.message)) : null,
    employment ? section('Something wrong?', h('details', {}, h('summary', {}, 'Raise a dispute about this pay check'),
      disputeForm(employment.linkId, { subject: 'pay', employmentId: a.employmentId, assessmentId: a.id }, async () => {
        flashAfter('Your dispute was sent. Your employer will answer it.');
        location.hash = '#/requests';
      }))) : null,
  );
}
