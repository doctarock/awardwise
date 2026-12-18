// Organisation administration: users and roles, organisation details and
// workplaces, and the audit log.
import {
  api, badge, facts, field, flash, fmtTime, h, inlineAction, orgGet, orgPatch, orgPost, pageHead, ROLE_LABELS, section, select, show, state, submitting, table,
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

export async function settingsView() {
  const [org, workplaces] = await Promise.all([api('GET', `/api/v1/organisations/${state.org.id}`).then((r) => r.data), orgGet('/workplaces')]);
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
