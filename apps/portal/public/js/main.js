// AwardWise employer portal (Milestone 011, ADR-0026): sign-in, organisation
// choice, navigation by permission, and the hash router.
import { api, badge, clearFlash, field, flash, flashAfter, h, secondFactorStep, show, state, submitting, section, ROLE_LABELS } from './ui.js';
import { dashboardView } from './views/dashboard.js';
import { employeeView, importView, workforceView } from './views/workforce.js';
import { classificationListView, classificationRequestView, newClassificationView } from './views/classification.js';
import { assessmentView, complianceView, newAssessmentView, remediationsView } from './views/compliance.js';
import { peopleView } from './views/people.js';
import { reportsView } from './views/reports.js';
import { connectionView, payRunView, payrollImportView, payrollView } from './views/payroll.js';
import { auditView, membersView, settingsView } from './views/organisation.js';

const P = {
  ORG_READ: 'organisation.read', EMPLOYEES_READ: 'employees.read', CLASSIFICATION_READ: 'classification.read',
  COMPLIANCE_READ: 'compliance.read', PAYROLL_READ: 'payroll.read', MEMBERS_READ: 'members.read', AUDIT_READ: 'audit.read', WORKPLACES_READ: 'workplaces.read',
};

/** Sections in the side navigation, each shown only when the role has its permission. */
const SECTIONS = [
  { path: 'dashboard', label: 'Dashboard', perm: P.ORG_READ },
  { path: 'workforce', label: 'Workforce', perm: P.EMPLOYEES_READ },
  { path: 'people', label: 'Claims, requests & disputes', perm: P.EMPLOYEES_READ },
  { path: 'classification', label: 'Classification', perm: P.CLASSIFICATION_READ },
  { path: 'compliance', label: 'Compliance', perm: P.COMPLIANCE_READ },
  { path: 'remediation', label: 'Remediation', perm: P.COMPLIANCE_READ },
  { path: 'payroll', label: 'Payroll', perm: P.PAYROLL_READ },
  { path: 'reports', label: 'Reports', perm: P.EMPLOYEES_READ },
  { path: 'members', label: 'Users & roles', perm: P.MEMBERS_READ },
  { path: 'settings', label: 'Organisation', perm: P.WORKPLACES_READ },
  { path: 'audit', label: 'Audit log', perm: P.AUDIT_READ },
];

/** [pattern, view] — the first match wins. Patterns are matched against the path after #/o/<orgId>/. */
const UUID = '([0-9a-f-]{36})';
const ROUTES = [
  [/^dashboard$/, () => dashboardView()],
  [/^workforce$/, (_, q) => workforceView(q)],
  [/^workforce\/import$/, () => importView()],
  [new RegExp(`^employees/${UUID}$`), (m) => employeeView(m[1])],
  [/^people$/, () => peopleView()],
  [/^classification$/, (_, q) => classificationListView(q)],
  [/^classification\/new$/, (_, q) => newClassificationView(q)],
  [new RegExp(`^classification/${UUID}$`), (m) => classificationRequestView(m[1])],
  [/^compliance$/, (_, q) => complianceView(q)],
  [/^compliance\/new$/, (_, q) => newAssessmentView(q)],
  [new RegExp(`^assessments/${UUID}$`), (m) => assessmentView(m[1])],
  [/^remediation$/, (_, q) => remediationsView(q)],
  [/^payroll$/, () => payrollView()],
  [new RegExp(`^payroll/connections/${UUID}$`), (m) => connectionView(m[1])],
  [new RegExp(`^payroll/connections/${UUID}/import$`), (m, q) => payrollImportView(m[1], q)],
  [new RegExp(`^payroll/pay-runs/${UUID}$`), (m) => payRunView(m[1])],
  [/^reports$/, () => reportsView()],
  [/^members$/, () => membersView()],
  [/^settings$/, () => settingsView()],
  [/^audit$/, () => auditView()],
];

let organisations = [];

function signInView(message) {
  setSignedOut();
  const form = h('form', { class: 'stack' },
    field('Email', 'email', { type: 'email', required: true, autocomplete: 'username' }),
    field('Password', 'password', { type: 'password', required: true, autocomplete: 'current-password' }),
    h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Sign in'), h('a', { href: '/account/#/forgot-password' }, 'Forgot your password?')));
  form.addEventListener('submit', submitting(form, async (input) => {
    const r = await api('POST', '/api/v1/identity/login', input);
    state.csrf = r.data.csrfToken;
    const done = async () => {
      if (location.hash.startsWith('#/sign-in')) history.replaceState(null, '', '#/');
      await boot();
    };
    if (r.data.secondFactorRequired) return show(section('Two-step verification', secondFactorStep(done)));
    await done();
  }));
  show(
    message ? section(null, h('p', { class: 'status-ok' }, message)) : null,
    section('Sign in to the employer portal', form,
      h('p', { class: 'muted' }, 'New to AwardWise? ', h('a', { href: '/account/#/register' }, 'Create an account'), ', then set up your organisation here.')),
  );
}

function setSignedOut() {
  state.me = null;
  state.csrf = null;
  state.org = null;
  for (const id of ['user-nav', 'org-switch', 'side']) document.getElementById(id).hidden = true;
}

/** No organisation chosen: list them, or create the first one. */
function chooseOrganisationView() {
  setOrgChrome(null);
  const form = h('form', { class: 'grid' },
    field('Legal name', 'legalName', { required: true, maxlength: 300 }),
    field('Trading name (optional)', 'tradingName', { maxlength: 300 }),
    field('ABN (optional)', 'abn', { maxlength: 20, inputmode: 'numeric' }),
    h('div', {}, h('button', { type: 'submit' }, 'Create organisation')));
  form.addEventListener('submit', submitting(form, async (input) => {
    const r = await api('POST', '/api/v1/organisations', { legalName: input.legalName, tradingName: input.tradingName || null, abn: input.abn || null });
    flashAfter('Organisation created. You are its owner.');
    await loadOrganisations();
    location.hash = `#/o/${r.data.id}/dashboard`;
  }));
  show(
    h('h1', {}, 'Your organisations'),
    organisations.length
      ? section(null, h('ul', { class: 'items' }, organisations.map((o) => (o.status === 'closed' ? closedItem(o) : h('li', {},
        h('div', {}, h('a', { href: `#/o/${o.id}/dashboard` }, o.tradingName ?? o.legalName), h('div', { class: 'muted' }, o.legalName, o.abn ? ` · ABN ${o.abn}` : '')),
        h('span', { class: 'muted' }, ROLE_LABELS[o.myRole] ?? o.myRole))))))
      : section(null, h('p', {}, 'You are not a member of any organisation yet. If your employer uses AwardWise, ask them to add you; or create your own below.'),
        h('p', { class: 'muted' }, 'Looking for your own employment records? Open ', h('a', { href: '/my/' }, 'My work'), '.')),
    section('Create an organisation', h('p', { class: 'muted' }, 'You become its owner and can add other people with their own roles.'), form),
  );
}

/** A closed organisation (ADR-0035): when it will be deleted, and for owners a way back. */
function closedItem(o) {
  const on = o.deleteAfter ? new Date(o.deleteAfter).toLocaleDateString('en-AU', { dateStyle: 'long' }) : null;
  const reopen = h('button', { type: 'button', class: 'secondary' }, 'Reopen');
  reopen.addEventListener('click', async () => {
    reopen.disabled = true;
    try {
      await api('POST', `/api/v1/organisations/${o.id}/reopen`);
      flashAfter(`${o.tradingName ?? o.legalName} is open again.`);
      await loadOrganisations();
      location.hash = `#/o/${o.id}/dashboard`;
    } catch (err) {
      reopen.disabled = false;
      flash(err.message, 'error');
    }
  });
  return h('li', {},
    h('div', {}, h('strong', {}, o.tradingName ?? o.legalName), ' ', badge('closed'),
      h('div', { class: 'muted' }, on ? `Closed. All its records will be deleted on ${on}.` : 'Closed.', o.myRole === 'owner' ? ' You can reopen it until then.' : ' An owner can reopen it until then.')),
    o.myRole === 'owner' ? reopen : h('span', { class: 'muted' }, ROLE_LABELS[o.myRole] ?? o.myRole));
}

function setOrgChrome(org) {
  const side = document.getElementById('side');
  const sw = document.getElementById('org-switch');
  if (!org) {
    side.hidden = true;
    sw.hidden = organisations.length === 0;
    sw.replaceChildren(h('a', { href: '#/' }, 'All organisations'));
    return;
  }
  const sel = h('select', { 'aria-label': 'Organisation', onchange: (e) => { location.hash = e.target.value ? `#/o/${e.target.value}/dashboard` : '#/'; } },
    organisations.map((o) => h('option', { value: o.id, selected: o.id === org.id }, o.tradingName ?? o.legalName)),
    h('option', { value: '' }, 'All organisations…'));
  sw.replaceChildren(sel, h('span', { class: 'muted role' }, ROLE_LABELS[org.myRole] ?? org.myRole));
  sw.hidden = false;
  side.replaceChildren(h('ul', {}, SECTIONS.filter((s) => state.can(s.perm)).map((s) => h('li', {}, h('a', { href: `#/o/${org.id}/${s.path}`, 'data-section': s.path }, s.label)))));
  side.hidden = false;
}

function markCurrent(path) {
  const top = path.split('/')[0];
  const sectionOf = { employees: 'workforce', assessments: 'compliance' }[top] ?? top;
  for (const a of document.querySelectorAll('#side a')) {
    if (a.dataset.section === sectionOf) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
}

async function loadOrganisations() {
  organisations = (await api('GET', '/api/v1/organisations')).data;
}

async function enterOrganisation(orgId) {
  if (state.org?.id === orgId) return true;
  try {
    const org = (await api('GET', `/api/v1/organisations/${orgId}`)).data;
    const perms = new Set(org.myPermissions ?? []);
    state.org = org;
    state.can = (p) => perms.has(p);
    if (!organisations.some((o) => o.id === org.id)) await loadOrganisations();
    setOrgChrome(org);
    return true;
  } catch (err) {
    if (err.status === 404) {
      state.org = null;
      flashAfter('That organisation was not found, or you are not an active member of it.', 'error');
      location.hash = '#/';
      return false;
    }
    throw err;
  }
}

async function route() {
  const [rawPath, query = ''] = location.hash.replace(/^#\/?/, '').split('?');
  const q = new URLSearchParams(query);
  clearFlash();
  try {
    if (rawPath === 'sign-in' || !state.me) return signInView();
    const m = /^o\/([0-9a-f-]{36})(?:\/(.*))?$/.exec(rawPath);
    if (!m) {
      state.org = null;
      await loadOrganisations(); // statuses change: closed, reopened, deleted
      return chooseOrganisationView();
    }
    if (!(await enterOrganisation(m[1]))) return undefined;
    const path = m[2] || 'dashboard';
    markCurrent(path);
    for (const [re, view] of ROUTES) {
      const match = re.exec(path);
      if (match) return await view(match, q);
    }
    location.hash = `#/o/${m[1]}/dashboard`;
  } catch (err) {
    if (err.status === 401) return signInView('Your session has ended. Sign in again.');
    if (err.status === 403) return show(section(null, h('p', {}, 'Your role cannot open this page.')));
    flash(err.message, 'error');
  }
  return undefined;
}

async function refreshUnread() {
  try {
    const s = (await api('GET', '/api/v1/notifications/summary')).data;
    const el = document.getElementById('unread');
    el.textContent = s.unread > 99 ? '99+' : String(s.unread);
    el.hidden = !s.unread;
  } catch { /* the badge is best effort */ }
}

/**
 * Back from signing in to a payroll provider (ADR-0037): the provider sends the
 * person to /portal/?code=…&state=…. The code leaves the address bar at once.
 */
async function returnFromProvider() {
  const q = new URLSearchParams(location.search);
  if (!q.has('state')) return;
  const code = q.get('code');
  const providerState = q.get('state');
  const problem = q.get('error');
  history.replaceState(null, '', location.pathname);
  const orgId = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\./.exec(providerState ?? '')?.[1];
  if (!orgId || !state.me) {
    flashAfter('The payroll provider sent you back, but this sign-in cannot be finished here. Sign in to AwardWise, then start again from the connection.', 'error');
    return;
  }
  if (problem || !code) {
    location.hash = `#/o/${orgId}/payroll`;
    flashAfter(problem === 'access_denied' ? 'You did not allow AwardWise to read your payroll data, so nothing was connected.' : 'The payroll provider did not complete the sign-in. Nothing was connected.', 'error');
    return;
  }
  try {
    const r = await api('POST', `/api/v1/organisations/${orgId}/payroll/oauth/complete`, { code, state: providerState });
    location.hash = `#/o/${orgId}/payroll/connections/${r.data.connection.id}`;
    flashAfter('Signed in to the payroll provider. The first sync has started; refresh this page in a minute to see it.');
  } catch (err) {
    location.hash = `#/o/${orgId}/payroll`;
    flashAfter(err.message, 'error');
  }
}

async function boot() {
  try {
    const r = await api('GET', '/api/v1/identity/me');
    state.me = r.data.user;
    state.secondFactor = r.data.secondFactor;
    state.csrf = r.data.csrfToken;
    document.getElementById('whoami').textContent = state.me.email;
    document.getElementById('user-nav').hidden = false;
    await loadOrganisations();
    refreshUnread();
  } catch (err) {
    if (err.status !== 401) flash(err.message, 'error');
    setSignedOut();
  }
  await returnFromProvider();
  await route();
}

document.getElementById('logout').addEventListener('click', async () => {
  try {
    await api('POST', '/api/v1/identity/logout');
  } catch { /* signed out either way */ }
  history.replaceState(null, '', '#/sign-in');
  signInView('You have signed out.');
});
window.addEventListener('hashchange', route);
setInterval(() => { if (state.me && document.visibilityState === 'visible') refreshUnread(); }, 60_000);
boot();
