// Requests and disputes: corrections to an employer's record of the person,
// and disputes about their classification, pay, progression or entitlements.
import { badge, flash, fmtDate, fmtTime, guarded, h, pageHead, section, select, show, table } from '/portal/js/ui.js';
import { disputeForm, FIELD_LABELS, me, mePost, outcomeBadge, SUBJECTS } from '../my.js';

const subjectLabel = (s) => SUBJECTS.find(([k]) => k === s)?.[1] ?? s;

export async function requestsView() {
  const [disputes, corrections, links] = await Promise.all([me('/disputes'), me('/change-requests'), me('/employment-links')]);
  const verified = links.filter((l) => l.status === 'verified');
  const reload = () => requestsView();
  const withdraw = (path, label) => h('button', { type: 'button', class: 'secondary', onclick: (e) => guarded(async () => { await mePost(path); flash(label); await reload(); }, e.currentTarget) }, 'Withdraw');

  // The dispute form, for the one employer or the one chosen.
  const formBox = h('div', {});
  const pick = (linkId) => formBox.replaceChildren(disputeForm(linkId, {}, async () => { flash('Your dispute was sent. Your employer will answer it.'); await reload(); }));
  const chooser = verified.length > 1 ? select('With which employer?', 'linkId', verified.map((l) => [l.id, l.organisationName])) : null;
  chooser?.querySelector('select').addEventListener('change', (e) => pick(e.target.value));
  if (verified.length) pick(verified[0].id);
  const raise = h('div', {}, chooser, formBox);

  show(
    pageHead('Requests & disputes'),
    section('Disputes',
      h('p', { class: 'muted' }, 'A dispute tells your employer that something about your employment is wrong. Another person at your employer answers it: agreed, partly agreed or not agreed, with their reasons. If you are still not satisfied, the Fair Work Ombudsman can help.'),
      table([
        { label: 'Raised', render: (d) => fmtTime(d.raisedAt) },
        { label: 'Employer', render: (d) => d.organisationName },
        { label: 'About', render: (d) => [subjectLabel(d.subject), d.assessmentId ? h('div', {}, h('a', { href: `#/pay/${d.assessmentId}` }, 'the pay check')) : null,
          d.periodStart ? h('div', { class: 'muted' }, `${fmtDate(d.periodStart)} – ${fmtDate(d.periodEnd)}`) : null] },
        { label: 'What you said', render: (d) => d.statement },
        { label: 'Answer', render: (d) => [outcomeBadge(d), d.response ? h('div', {}, d.response) : null, d.closedAt ? h('div', { class: 'muted' }, fmtTime(d.closedAt)) : null] },
        { label: '', render: (d) => (d.status === 'open' ? withdraw(`/disputes/${d.id}/withdraw`, 'Dispute withdrawn.') : null) },
      ], disputes, 'You have not raised any disputes.'),
      verified.length ? h('details', {}, h('summary', {}, 'Raise a dispute'), raise) : h('p', { class: 'muted' }, 'You can raise a dispute once an employer has confirmed your link.')),
    section('Corrections to an employer\'s record',
      table([
        { label: 'Asked', render: (c) => fmtTime(c.createdAt) },
        { label: 'Change', render: (c) => (c.field === 'other' ? 'Something else' : `${FIELD_LABELS[c.field]}: ${c.currentValue ?? '—'} → ${c.proposedValue ?? '—'}`) },
        { label: 'Reason', render: (c) => c.reason },
        { label: 'Status', render: (c) => [badge(c.status), c.resolutionNote ? h('div', { class: 'muted' }, c.resolutionNote) : null] },
        { label: '', render: (c) => (c.status === 'open' ? withdraw(`/change-requests/${c.id}/withdraw`, 'Request withdrawn.') : null) },
      ], corrections, 'You have not asked for any corrections.'),
      h('p', { class: 'muted' }, 'To ask for a correction, open ', h('a', { href: '#/employers' }, 'Employers'), '.')),
  );
}
