// Organisation administration: users and roles, organisation details and
// workplaces, closing the organisation, and the audit log.
import {
  api, badge, facts, field, flash, flashAfter, fmtTime, h, inlineAction, orgGet, orgPatch, orgPost, pageHead, ROLE_LABELS, section, select, show, state, submitting, table,
} from '../ui.js';

const ROLE_HELP = {
  owner: 'Full control, including the owner role.',
  admin: 'Full control except changes involving the owner role.',
  hr_manager: 'Manages workplaces, employees, classification and compliance.',
  payroll_officer: 'Reads the workforce and classifications; assesses pay and manages remediation.',
  auditor: 'Read-only, including the audit log.',
};
const STATES = ['ACT', 'NSW', 'NT', 'QLD', 'SA', 'TAS', 'VIC', 'WA'];

export async function membersView() {
  const members = await orgGet('/members');
  const reload = () => membersView();
  const canManage = state.can('members.manage');
  const roleOptions = Object.entries(ROLE_LABELS).filter(([k]) => k !== 'owner' || state.org.myRole === 'owner');
  const add = h('form', { class: 'grid' },
    field('Email of their AwardWise account', 'email', { type: 'email', required: true }),
    select('Role', 'role', roleOptions, { value: 'hr_manager' }),
    h('div', {}, h('button', { type: 'submit' }, 'Add member')));
  add.addEventListener('submit', submitting(add, async (input) => {
    await orgPost('/members', input);
    flash(`${input.email} added.`);
    await reload();
  }));
  show(
    pageHead('Users & roles'),
    section(null, table([
      { label: 'Person', render: (m) => [m.displayName, h('div', { class: 'muted' }, m.accountClosed ? 'account closed' : m.email)] },
      { label: 'Role', render: (m) => ROLE_LABELS[m.role] ?? m.role },
      { label: 'Status', render: (m) => badge(m.status) },
      { label: '', render: (m) => (!canManage || m.userId === state.me.id ? (m.userId === state.me.id ? h('span', { class: 'muted' }, 'you') : null) : [
        inlineAction('Change role', { submitLabel: 'Save', fields: [() => select('Role', 'role', roleOptions, { value: m.role })],
          onSubmit: async ({ role }) => { await orgPatch(`/members/${m.id}`, { role }); flash('Role changed.'); await reload(); } }), ' ',
        m.status === 'active'
          ? inlineAction('Suspend', { submitLabel: 'Suspend access', fields: [], onSubmit: async () => { await orgPatch(`/members/${m.id}`, { status: 'suspended' }); flash('Suspended.'); await reload(); } })
          : m.status === 'suspended' ? inlineAction('Reinstate', { submitLabel: 'Reinstate', fields: [], onSubmit: async () => { await orgPatch(`/members/${m.id}`, { status: 'active' }); flash('Reinstated.'); await reload(); } }) : null,
        m.status !== 'removed' ? [' ', inlineAction('Remove', { submitLabel: 'Remove from organisation', fields: [], onSubmit: async () => { await orgPatch(`/members/${m.id}`, { status: 'removed' }); flash('Removed.'); await reload(); } })] : null,
      ]) },
    ], members)),
    canManage ? section('Add a member', h('p', { class: 'muted' }, 'They need an AwardWise account first. Members are staff of the organisation; employees connect through an invitation from their record instead.'), add) : null,
    section('Roles', facts(Object.entries(ROLE_LABELS).map(([k, v]) => [v, ROLE_HELP[k]]))),
  );
}

function workplaceForm(onSubmit, w = {}) {
  const form = h('form', { class: 'grid' },
    field('Name', 'name', { required: true, maxlength: 200, value: w.name ?? '' }),
    field('Address', 'addressLine1', { maxlength: 200, value: w.addressLine1 ?? '' }),
    field('Suburb', 'suburb', { maxlength: 100, value: w.suburb ?? '' }),
    select('State', 'state', STATES, { required: true, value: w.state ?? 'NSW' }),
    field('Postcode', 'postcode', { pattern: '\\d{4}', maxlength: 4, value: w.postcode ?? '' }),
    h('div', {}, h('button', { type: 'submit' }, w.id ? 'Save' : 'Add workplace')));
  form.addEventListener('submit', submitting(form, (i) => onSubmit({ name: i.name, addressLine1: i.addressLine1 || null, suburb: i.suburb || null, state: i.state, postcode: i.postcode || null })));
  return form;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Owners only (ADR-0035): what closing does, the download to keep, and the confirmation. */
function closeSection(org, p) {
  const name = org.tradingName ?? org.legalName;
  const form = h('form', { class: 'stack' },
    field(`Type the organisation's name (${name}) to confirm`, 'confirmName', { required: true, maxlength: 300, autocomplete: 'off' }),
    field('Your password', 'password', { type: 'password', required: true, autocomplete: 'current-password' }),
    state.secondFactor?.enabled ? field('Code from your authenticator app, or a recovery code', 'code', { required: true, autocomplete: 'one-time-code', maxlength: 20 }) : null,
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'downloaded', required: true }), 'I have downloaded the records I need to keep'),
    h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'danger' }, 'Close this organisation')));
  form.addEventListener('submit', submitting(form, async ({ confirmName, password, code }) => {
    const r = await orgPost('/closure', code ? { confirmName, password, code } : { confirmName, password });
    flashAfter(`${name} is closed. Its records will be deleted on ${new Date(r.deleteAfter).toLocaleDateString('en-AU', { dateStyle: 'long' })} unless an owner reopens it.`);
    state.org = null;
    location.hash = '#/';
  }));
  const affected = [
    p.members > 1 && `${plural(p.members - 1, 'other member')} lose access at once.`,
    p.employees > 0 && `${plural(p.employees, 'employee record')}, with their employments${p.payRuns ? `, ${plural(p.payRuns, 'pay run')}` : ''}, assessments and history, are deleted after ${p.days} days.`,
    p.linkedEmployees > 0 && `${plural(p.linkedEmployees, 'linked employee')} ${p.linkedEmployees === 1 ? 'is' : 'are'} told, and can download their own records until then. Their qualifications and evidence stay theirs.`,
    (p.openDisputes || p.openCorrections) && `Open requests stay unanswered: ${[p.openDisputes && plural(p.openDisputes, 'dispute'), p.openCorrections && plural(p.openCorrections, 'correction')].filter(Boolean).join(' and ')}.`,
  ].filter(Boolean);
  return section('Close this organisation',
    h('p', {}, 'Closing stops everyone using it straight away. An owner can reopen it for ', h('strong', {}, `${p.days} days`), '; after that all its records are deleted for good. The audit log of what happened is kept, without names.'),
    affected.length ? h('ul', {}, affected.map((t) => h('li', {}, t))) : null,
    h('p', { class: 'status-warn' }, 'You must keep employee and pay records for 7 years (Fair Work Act, s 535). AwardWise will not keep them for you once the organisation is deleted. ',
      h('a', { href: `/api/v1/organisations/${org.id}/reports/organisation-records.json`, download: '' }, 'Download all its records'), ' first.'),
    h('details', {}, h('summary', {}, 'Close this organisation'), form));
}

export async function settingsView() {
  const owner = state.org.myRole === 'owner';
  const [org, workplaces, closure] = await Promise.all([
    api('GET', `/api/v1/organisations/${state.org.id}`).then((r) => r.data), orgGet('/workplaces'), owner ? orgGet('/closure') : null]);
  const reload = () => settingsView();
  const canOrg = state.can('organisation.manage');
  const canWp = state.can('workplaces.manage');
  const orgForm = h('form', { class: 'grid' },
    field('Legal name', 'legalName', { required: true, maxlength: 300, value: org.legalName }),
    field('Trading name', 'tradingName', { maxlength: 300, value: org.tradingName ?? '' }),
    field('ABN', 'abn', { maxlength: 20, value: org.abn ?? '' }),
    h('div', {}, h('button', { type: 'submit' }, 'Save')));
  orgForm.addEventListener('submit', submitting(orgForm, async (i) => {
    const updated = await orgPatch('', { legalName: i.legalName, tradingName: i.tradingName || null, abn: i.abn || null });
    Object.assign(state.org, updated);
    flash('Saved.');
    await reload();
  }));
  show(
    pageHead('Organisation'),
    section('Details', facts([['Legal name', org.legalName], ['Trading name', org.tradingName], ['ABN', org.abn], ['Your role', ROLE_LABELS[org.myRole]]]),
      canOrg ? h('details', {}, h('summary', {}, 'Edit details'), orgForm) : null),
    section('Workplaces', table([
      { label: 'Name', render: (w) => w.name },
      { label: 'Address', render: (w) => [w.addressLine1, w.suburb, w.state, w.postcode].filter(Boolean).join(', ') },
      { label: 'Status', render: (w) => badge(w.status) },
      { label: '', render: (w) => (canWp ? [
        inlineAction(w.status === 'active' ? 'Archive' : 'Restore', { submitLabel: w.status === 'active' ? 'Archive workplace' : 'Restore workplace', fields: [],
          onSubmit: async () => { await orgPatch(`/workplaces/${w.id}`, { status: w.status === 'active' ? 'archived' : 'active' }); flash('Saved.'); await reload(); } }),
      ] : null) },
    ], workplaces ?? [], 'No workplaces yet.'),
    canWp ? h('details', {}, h('summary', {}, 'Add a workplace'), workplaceForm(async (input) => { await orgPost('/workplaces', input); flash('Workplace added.'); await reload(); })) : null),
    closure ? closeSection(org, closure) : null,
  );
}

export async function auditView() {
  const [r, members] = await Promise.all([
    api('GET', `/api/v1/organisations/${state.org.id}/audit-events?limit=100`),
    state.can('members.read') ? orgGet('/members') : null,
  ]);
  const names = new Map((members ?? []).map((m) => [m.userId, m.displayName]));
  show(
    pageHead('Audit log'),
    section(null, h('p', { class: 'muted' }, 'The latest 100 events. Viewing an employee record, opening shared evidence and downloading a report are recorded here too.'),
      table([
        { label: 'When', render: (e) => fmtTime(e.occurredAt) },
        { label: 'Action', render: (e) => e.action },
        { label: 'Who', render: (e) => (e.actorUserId === state.me.id ? 'you' : e.actorType === 'user' ? (names.get(e.actorUserId) ?? 'another account') : e.actorType) },
        { label: 'Target', render: (e) => (e.targetType ? `${e.targetType}` : '—') },
        { label: 'Details', render: (e) => (e.details && Object.keys(e.details).length ? h('code', { class: 'small' }, JSON.stringify(e.details)) : '') },
      ], r.data, 'No events.')),
  );
}
