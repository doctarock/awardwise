// AwardWise portals: shared helpers, used by the employer portal (/portal/) and
// the employee portal (/my/). Vanilla JS modules, no build step.
// The DOM is built with textContent and attributes, never innerHTML with data.

export const state = { me: null, csrf: null, org: null, can: () => false };

const app = () => document.getElementById('app');
const flashEl = () => document.getElementById('flash');

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

/** Replace the page body; empty sections are skipped. */
export function show(...children) {
  app().replaceChildren(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== ''));
  window.scrollTo(0, 0);
}

export function flash(message, kind = 'ok') {
  flashEl().replaceChildren(h('div', { class: `msg ${kind}`, role: kind === 'error' ? 'alert' : null }, message));
  if (kind === 'ok') setTimeout(() => flashEl().replaceChildren(), 5000);
}
/** A message for the page about to be shown (the router clears messages on every route change). */
let pendingFlash = null;
export function flashAfter(message, kind = 'ok') {
  pendingFlash = { message, kind };
}
/** Called by the router before each page: show a queued message, or clear the old one. */
export function clearFlash() {
  if (pendingFlash) {
    const { message, kind } = pendingFlash;
    pendingFlash = null;
    flash(message, kind);
  } else {
    flashEl().replaceChildren();
  }
}

function errorText(body, status) {
  const e = body?.error;
  if (!e) return `Request failed (${status})`;
  const details = Array.isArray(e.details) ? e.details.map((d) => `${d.field ?? ''} ${d.message}`.trim()).slice(0, 8).join('; ') : '';
  return [e.message, details].filter(Boolean).join(' — ');
}

export async function api(method, path, body) {
  const init = { method, headers: { accept: 'application/json' }, credentials: 'same-origin' };
  if (method !== 'GET' && state.csrf) init.headers['x-csrf-token'] = state.csrf;
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['content-type'] = 'application/json';
  }
  const res = await fetch(path, init);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const err = new Error(errorText(json, res.status));
    err.status = res.status;
    err.details = json?.error?.details;
    throw err;
  }
  return json;
}

/** GET within the current organisation; a 403 (role cannot see it) becomes null. */
export const orgGet = (path) => api('GET', `${orgBase()}${path}`).then((r) => r.data, (err) => (err.status === 403 ? null : Promise.reject(err)));
export const orgPost = (path, body = {}) => api('POST', `${orgBase()}${path}`, body).then((r) => r.data);
export const orgPatch = (path, body) => api('PATCH', `${orgBase()}${path}`, body).then((r) => r.data);
export const orgBase = () => `/api/v1/organisations/${state.org.id}`;
export const link = (path) => `#/o/${state.org.id}/${path}`;

export function formData(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') out[el.name] = el.checked;
    else if (el.type === 'radio') { if (el.checked) out[el.name] = el.value; }
    else out[el.name] = el.value;
  }
  return out;
}

export async function guarded(fn, button) {
  if (button) button.disabled = true;
  try {
    await fn();
  } catch (err) {
    if (err.status === 401) { location.hash = '#/sign-in'; return; }
    flash(err.message, 'error');
  } finally {
    if (button && button.isConnected) button.disabled = false;
  }
}

export function submitting(form, fn) {
  return (e) => {
    e.preventDefault();
    guarded(() => fn(formData(form)), form.querySelector('button[type="submit"]'));
  };
}

export const field = (label, name, attrs = {}) => h('label', {}, label, h('input', { name, ...attrs }));
export const select = (label, name, options, attrs = {}) => h('label', {}, label, h('select', { name, ...attrs },
  options.map((o) => (Array.isArray(o) ? h('option', { value: o[0], selected: attrs.value === o[0] }, o[1]) : h('option', { value: o, selected: attrs.value === o }, o)))));
export const textarea = (label, name, attrs = {}) => h('label', {}, label, h('textarea', { name, rows: 3, ...attrs }, attrs.value ?? ''));

export function table(columns, rows, empty = 'None.') {
  if (!rows?.length) return h('p', { class: 'muted' }, empty);
  return h('div', { class: 'table-wrap' }, h('table', { class: 'data' },
    h('thead', {}, h('tr', {}, columns.map((c) => h('th', { class: c.num ? 'num' : null }, c.label)))),
    h('tbody', {}, rows.map((r) => h('tr', {}, columns.map((c) => h('td', { class: c.num ? 'num' : null }, c.render(r))))))));
}

/** A button that opens a small inline form (no browser dialogs). */
export function inlineAction(label, { fields = [], submitLabel = label, cls = 'secondary', onSubmit }) {
  const wrap = h('span', { class: 'inline-action' });
  const open = h('button', { type: 'button', class: cls, onclick: () => {
    const form = h('form', { class: 'inline' }, ...fields.map((f) => f()),
      h('button', { type: 'submit' }, submitLabel), h('button', { type: 'button', class: 'link', onclick: () => wrap.replaceChildren(open) }, 'Cancel'));
    form.addEventListener('submit', submitting(form, onSubmit));
    wrap.replaceChildren(form);
    form.querySelector('input, select, textarea')?.focus();
  } }, label);
  wrap.append(open);
  return wrap;
}
export const noteField = (label, required, name = 'note') => () => h('label', {}, label, h('input', { name, required, maxlength: 2000 }));

export const section = (title, ...body) => h('section', {}, title ? h('h2', {}, title) : null, ...body);
export const pageHead = (title, ...extra) => h('div', { class: 'page-head' }, h('h1', {}, title), extra.length ? h('div', { class: 'actions' }, ...extra) : null);
export const facts = (pairs) => h('dl', { class: 'facts' }, pairs.filter(Boolean).map(([k, v]) => [h('dt', {}, k), h('dd', {}, v ?? '—')]));

export const badge = (status, text) => h('span', { class: `badge ${status}` }, text ?? String(status).replaceAll('_', ' '));
export const fmtDate = (d) => (d ? new Date(`${String(d).slice(0, 10)}T00:00:00`).toLocaleDateString('en-AU', { dateStyle: 'medium' }) : '—');
export const fmtTime = (t) => (t ? new Date(t).toLocaleString('en-AU', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
export const money = (v) => (v === null || v === undefined ? '—'
  : `${Number(v) < 0 ? '−' : ''}$${Math.abs(Number(v)).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
export const today = () => new Date().toISOString().slice(0, 10);
export const personName = (e) => (e ? `${e.preferredName ?? e.givenName} ${e.familyName}` : '—');

/** Words for the five finding categories (ADR-0020). Never "breach" or "underpaid" for a potential discrepancy. */
export const CATEGORY = {
  confirmed_discrepancy: 'Discrepancy',
  potential_discrepancy: 'Possible discrepancy',
  unresolved_interpretation: 'Needs interpretation',
  missing_information: 'Missing information',
  no_discrepancy: 'No discrepancy',
};
export const category = (c) => (c ? badge(c, CATEGORY[c] ?? c) : h('span', { class: 'muted' }, 'Not assessed'));

export const ROLE_LABELS = { owner: 'Owner', admin: 'Administrator', hr_manager: 'HR manager', payroll_officer: 'Payroll officer', auditor: 'Auditor' };
export const EMPLOYMENT_TYPES = [['full_time', 'Full time'], ['part_time', 'Part time'], ['casual', 'Casual']];
export const ENGAGEMENTS = [['ongoing', 'Ongoing'], ['fixed_term', 'Fixed term'], ['apprenticeship', 'Apprenticeship'], ['traineeship', 'Traineeship']];
export const label = (pairs, v) => pairs.find(([k]) => k === v)?.[1] ?? v ?? '—';

/** The award data behind a result has not yet been checked by a person (ADR-0022). */
export const unreviewedNote = (status) => (status === 'unreviewed'
  ? h('p', { class: 'notice' }, 'This uses award data published from the official source but not yet reviewed by AwardWise staff. Treat the result as provisional.')
  : null);

/** After the password, for an account with two-step verification (ADR-0032). Shared with the employee pages. */
export function secondFactorStep(onDone) {
  const form = h('form', { class: 'stack' },
    field('Code from your authenticator app, or a recovery code', 'code', { required: true, autocomplete: 'one-time-code', inputmode: 'numeric', maxlength: 20, autofocus: true }),
    h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Continue'), h('a', { href: '/account/#/sign-in' }, 'Start again')));
  form.addEventListener('submit', submitting(form, async ({ code }) => {
    const r = await api('POST', '/api/v1/identity/second-factor/verify', { code });
    state.csrf = r.data.csrfToken;
    await onDone();
  }));
  return form;
}
