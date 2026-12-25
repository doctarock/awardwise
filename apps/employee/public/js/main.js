// AwardWise employee portal (Milestone 012, ADR-0027): sign-in, navigation and
// the hash router. Everything shown is the person's own: their employers'
// records of them (over a verified link), what those employers chose to
// share, and their own qualifications and evidence.
import { api, clearFlash, field, flash, h, secondFactorStep, section, show, state, submitting } from '/portal/js/ui.js';
import { homeView } from './views/home.js';
import { employersView, employmentView } from './views/employment.js';
import { payListView, payView } from './views/pay.js';
import { requestsView } from './views/requests.js';
import { recordsView } from './views/records.js';
import { reportsView } from './views/reports.js';

const SECTIONS = [
  { path: '', label: 'Home' },
  { path: 'employers', label: 'Employers' },
  { path: 'pay', label: 'Pay checks' },
  { path: 'requests', label: 'Requests & disputes' },
  { path: 'records', label: 'Qualifications & evidence' },
  { path: 'reports', label: 'Downloads' },
];

const UUID = '([0-9a-f-]{36})';
const ROUTES = [
  [/^$/, () => homeView()],
  [/^employers$/, () => employersView()],
  [new RegExp(`^employment/${UUID}$`), (m, q) => employmentView(m[1], q)],
  [/^pay$/, () => payListView()],
  [new RegExp(`^pay/${UUID}$`), (m) => payView(m[1])],
  [/^requests$/, () => requestsView()],
  [/^records$/, () => recordsView()],
  [/^reports$/, () => reportsView()],
];
const SECTION_OF = { employment: 'employers' };

function setSignedOut() {
  state.me = null;
  state.csrf = null;
  document.getElementById('user-nav').hidden = true;
  document.getElementById('side').hidden = true;
}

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
    section('Sign in to see your work records', form,
      h('p', { class: 'muted' }, 'New to AwardWise? ', h('a', { href: '/account/#/register' }, 'Create an account'),
        '. Your account is yours: it stays with you when you change jobs.')),
  );
}

function setChrome() {
  const side = document.getElementById('side');
  side.replaceChildren(h('ul', {}, SECTIONS.map((s) => h('li', {}, h('a', { href: `#/${s.path}`, 'data-section': s.path }, s.label)))));
  side.hidden = false;
}

function markCurrent(path) {
  const top = path.split('/')[0];
  const current = SECTION_OF[top] ?? top;
  for (const a of document.querySelectorAll('#side a')) {
    if (a.dataset.section === current) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
}

async function route() {
  const [rawPath, query = ''] = location.hash.replace(/^#\/?/, '').split('?');
  const q = new URLSearchParams(query);
  clearFlash();
  try {
    if (rawPath === 'sign-in' || !state.me) return signInView();
    markCurrent(rawPath);
    for (const [re, view] of ROUTES) {
      const match = re.exec(rawPath);
      if (match) return await view(match, q);
    }
    location.hash = '#/';
  } catch (err) {
    if (err.status === 401) return signInView('Your session has ended. Sign in again.');
    if (err.status === 404) return show(section(null, h('p', {}, 'This was not found. It may not be yours, or your employer may no longer share it with you.'), h('a', { href: '#/' }, 'Back to home')));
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

async function boot() {
  try {
    const r = await api('GET', '/api/v1/identity/me');
    state.me = r.data.user;
    state.csrf = r.data.csrfToken;
    document.getElementById('whoami').textContent = state.me.email;
    document.getElementById('nav-portal').hidden = !r.data.organisations?.length;
    document.getElementById('user-nav').hidden = false;
    setChrome();
    refreshUnread();
  } catch (err) {
    if (err.status !== 401) flash(err.message, 'error');
    setSignedOut();
  }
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
