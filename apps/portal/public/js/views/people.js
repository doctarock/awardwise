// Claims & requests (ADR-0014): account claims to verify, correction requests,
// disputes (ADR-0027), invitations and evidence employees have shared. Moved here from the
// account app, which now links to the portal.
import { badge, flash, fmtDate, fmtTime, h, inlineAction, link, noteField, orgGet, orgPost, pageHead, section, select, show, state, table } from '../ui.js';

const FIELD_LABELS = { given_name: 'Given name', family_name: 'Family name', preferred_name: 'Preferred name', contact_email: 'Contact email', other: 'Something else' };
const SUBJECTS = { pay: 'Pay', classification: 'Classification', progression: 'Progression', entitlement: 'An entitlement', other: 'Something else' };
const OUTCOMES = [['agreed', 'Agreed'], ['partly_agreed', 'Partly agreed'], ['not_agreed', 'Not agreed']];

export async function peopleView() {
  const [links, requests, invitations, shared, disputes] = await Promise.all([
    orgGet('/employment-links'), orgGet('/change-requests?status=open'), orgGet('/invitations'), orgGet('/shared-evidence'), orgGet('/disputes'),
  ]);
  const reload = () => peopleView();
  const canManage = state.can('employees.manage');
  const decide = (l, action, label, needsNote) => inlineAction(label, {
    cls: action === 'verify' ? '' : 'secondary', submitLabel: label,
    fields: [noteField(needsNote ? 'Reason (shown to the person)' : 'Note (optional)', needsNote)],
    onSubmit: async ({ note }) => { await orgPost(`/employment-links/${l.id}/${action}`, { note: note || null }); flash('Done.'); await reload(); },
  });
  const claimed = (links ?? []).filter((l) => l.status === 'claimed');
  const connected = (links ?? []).filter((l) => l.status === 'verified');
  const pending = (invitations ?? []).filter((i) => ['sending', 'sent'].includes(i.status));
  const employee = (x) => h('a', { href: link(`employees/${x.employeeId}`) }, x.employee ? `${x.employee.givenName} ${x.employee.familyName}` : 'Employee record');

  show(
    pageHead('Claims, requests & disputes'),
    section('Claims to decide',
      h('p', { class: 'muted' }, 'Someone accepted an invitation. Check the account belongs to the right person before you verify. Nobody can verify their own claim.'),
      table([
        { label: 'Employee record', render: employee },
        { label: 'Claimed by', render: (l) => [l.claimant.displayName, h('div', { class: 'muted' }, l.claimant.email, l.claimant.emailVerified ? ' (confirmed)' : ' (not confirmed)')] },
        { label: 'When', render: (l) => fmtTime(l.claimedAt) },
        { label: '', render: (l) => (!canManage ? null : l.userId === state.me.id ? h('span', { class: 'muted' }, 'Your own claim: another member must decide.') : [decide(l, 'verify', 'Verify', false), ' ', decide(l, 'reject', 'Reject', true)]) },
      ], claimed, 'No claims are waiting.')),
    section('Correction requests', table([
      { label: 'From', render: (c) => c.requester?.displayName ?? '—' },
      { label: 'Change', render: (c) => (c.field === 'other' ? 'Something else' : [FIELD_LABELS[c.field], h('div', {}, h('span', { class: 'diff-from' }, c.currentValue ?? '—'), ' → ', h('span', { class: 'diff-to' }, c.proposedValue ?? '—'))]) },
      { label: 'Reason', render: (c) => c.reason },
      { label: '', render: (c) => (!canManage ? null : c.requestedBy === state.me.id ? h('span', { class: 'muted' }, 'Your own request.') : [
        inlineAction(c.field === 'other' ? 'Mark resolved' : 'Accept and apply', { cls: '', fields: [noteField('Note (optional)', false)],
          onSubmit: async ({ note }) => { await orgPost(`/change-requests/${c.id}/accept`, { note: note || null }); flash('Accepted.'); await reload(); } }), ' ',
        inlineAction('Decline', { fields: [noteField('Reason (shown to the person)', true)],
          onSubmit: async ({ note }) => { await orgPost(`/change-requests/${c.id}/decline`, { note }); flash('Declined.'); await reload(); } }),
      ]) },
    ], requests ?? [], 'No open requests.')),
    section('Disputes',
      h('p', { class: 'muted' }, 'An employee says something about their employment is wrong. Look into it, then answer: the employee sees your outcome and response. Nobody answers a dispute they raised.'),
      table([
        { label: 'From', render: (d) => [h('a', { href: link(`employees/${d.employeeId}`) }, `${d.employee.preferredName ?? d.employee.givenName} ${d.employee.familyName}`), h('div', { class: 'muted' }, d.raisedBy.displayName)] },
        { label: 'About', render: (d) => [SUBJECTS[d.subject] ?? d.subject, d.assessmentId ? h('div', {}, h('a', { href: link(`assessments/${d.assessmentId}`) }, 'the shared assessment')) : null,
          d.periodStart ? h('div', { class: 'muted' }, `${fmtDate(d.periodStart)} – ${fmtDate(d.periodEnd)}`) : null] },
        { label: 'What they say', render: (d) => [d.statement, h('div', { class: 'muted' }, fmtTime(d.raisedAt))] },
        { label: 'Answer', render: (d) => (d.status === 'open'
          ? (!canManage ? badge('open') : d.raisedBy.userId === state.me.id ? h('span', { class: 'muted' }, 'You raised this: another member must answer.') : inlineAction('Answer', {
            cls: '', submitLabel: 'Send answer',
            fields: [() => select('Outcome', 'outcome', OUTCOMES), () => h('label', {}, 'Response (the employee sees it)', h('textarea', { name: 'response', required: true, maxlength: 4000, rows: 3 }))],
            onSubmit: async ({ outcome, response }) => { await orgPost(`/disputes/${d.id}/resolve`, { outcome, response }); flash('Answer sent.'); await reload(); },
          }))
          : [badge(d.status === 'resolved' ? d.outcome : d.status, d.status === 'resolved' ? OUTCOMES.find(([k]) => k === d.outcome)?.[1] : d.status), d.response ? h('div', {}, d.response) : null]) },
      ], disputes ?? [], 'No disputes.')),
    section('Connected accounts', table([
      { label: 'Employee record', render: employee },
      { label: 'Account', render: (l) => [l.claimant.displayName, h('div', { class: 'muted' }, l.claimant.email)] },
      { label: 'Since', render: (l) => fmtTime(l.decidedAt) },
      { label: '', render: (l) => (canManage && l.userId !== state.me.id ? decide(l, 'end', 'End link', true) : null) },
    ], connected, 'No connected accounts yet. Invite employees from their page in Workforce.')),
    section('Invitations waiting', table([
      { label: 'Employee record', render: employee },
      { label: 'Sent to', render: (i) => i.email },
      { label: 'Status', render: (i) => [badge(i.status === 'sent' ? 'invited' : i.status, i.status), h('div', { class: 'muted' }, `expires ${fmtTime(i.expiresAt)}`)] },
      { label: '', render: (i) => (canManage ? h('button', { type: 'button', class: 'link', onclick: async () => {
        try { await orgPost(`/invitations/${i.id}/revoke`); flash('Invitation revoked.'); await reload(); } catch (err) { flash(err.message, 'error'); }
      } }, 'Revoke') : null) },
    ], pending, 'None.')),
    section('Evidence shared with you',
      h('p', { class: 'muted' }, 'Visible only while the person keeps it shared and their link is verified. Opening a file is recorded in the audit log.'),
      table([
        { label: 'From', render: (s) => s.ownerName },
        { label: 'Evidence', render: (s) => [s.evidence.description, s.qualification ? h('div', { class: 'muted' }, s.qualification.title) : null] },
        { label: 'Shared', render: (s) => fmtTime(s.sharedAt) },
        { label: '', render: (s) => h('a', { href: `/api/v1/organisations/${state.org.id}/shared-evidence/${s.shareId}/content`, target: '_blank', rel: 'noopener' }, 'Open') },
      ], shared ?? [], 'Nothing shared.')),
  );
}
