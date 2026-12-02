// AwardWise account: sign-in, email links and the notification board.
// Vanilla JS, no build step. DOM is built with textContent and attributes,
// never innerHTML with data.

const app = document.getElementById('app');
const flashEl = document.getElementById('flash');
let csrf = null;
let me = null;
let pollTimer = null;

// ------------------------------------------------------------ helpers

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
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

function show(...children) {
  app.replaceChildren(...children.flat().filter((c) => c !== null && c !== undefined && c !== false && c !== ''));
}

function flash(message, kind = 'ok') {
  flashEl.replaceChildren(h('div', { class: `msg ${kind}` }, message));
  if (kind === 'ok') setTimeout(() => flashEl.replaceChildren(), 5000);
}

function errorText(body, status) {
  const e = body?.error;
  if (!e) return `Request failed (${status})`;
  const details = Array.isArray(e.details) ? e.details.filter((d) => d.field !== 'token').map((d) => `${d.field ?? ''} ${d.message}`.trim()).slice(0, 6).join('; ') : '';
  return [e.message, details].filter(Boolean).join(' — ');
}

async function api(method, path, body) {
  const init = { method, headers: { accept: 'application/json' }, credentials: 'same-origin' };
  if (method !== 'GET' && csrf) init.headers['x-csrf-token'] = csrf;
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['content-type'] = 'application/json';
  }
  const res = await fetch(path, init);
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const err = new Error(errorText(json, res.status));
    err.status = res.status;
    throw err;
  }
  return json;
}

function formData(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    out[el.name] = el.type === 'checkbox' ? el.checked : el.value;
  }
  return out;
}

const field = (label, name, attrs = {}) => h('label', {}, label, h('input', { name, ...attrs }));

async function guarded(fn, button) {
  if (button) button.disabled = true;
  try {
    await fn();
  } catch (err) {
    flash(err.message, 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

function submitting(form, fn) {
  return (e) => {
    e.preventDefault();
    guarded(() => fn(formData(form)), form.querySelector('button[type="submit"]'));
  };
}

const fmtTime = (t) => new Date(t).toLocaleString('en-AU', { dateStyle: 'medium', timeStyle: 'short' });

function relative(t) {
  const s = Math.round((Date.now() - new Date(t).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 7 * 86_400) return `${Math.floor(s / 86_400)} d ago`;
  return fmtTime(t);
}

/** Same-origin paths only; anything else is shown without a link. */
const safeLink = (link) => (typeof link === 'string' && /^\/[A-Za-z0-9#?_.~-]/.test(link) && !link.startsWith('//') ? link : null);

/** Read ?token= from the hash route, then remove it from the address bar and history. */
function takeToken(route) {
  const query = location.hash.split('?')[1] ?? '';
  const token = new URLSearchParams(query).get('token');
  history.replaceState(null, '', `${location.pathname}#/${route}`);
  return token;
}

// ------------------------------------------------------------ signed out

function setSignedOut() {
  me = null;
  csrf = null;
  clearInterval(pollTimer);
  document.getElementById('nav').hidden = true;
}

function signInView(message) {
  setSignedOut();
  const form = h('form', { class: 'stack' },
    field('Email', 'email', { type: 'email', required: true, autocomplete: 'username' }),
    field('Password', 'password', { type: 'password', required: true, autocomplete: 'current-password' }),
    h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Sign in'), h('a', { href: '#/forgot-password' }, 'Forgot your password?')));
  form.addEventListener('submit', submitting(form, async (input) => {
    const r = await api('POST', '/api/v1/identity/login', input);
    csrf = r.data.csrfToken;
    const next = sessionStorage.getItem(INVITE_KEY) ? '#/accept-invitation' : '#/notifications';
    if (!location.hash || location.hash.startsWith('#/sign-in') || next !== '#/notifications') history.replaceState(null, '', next);
    await boot();
  }));
  show(
    message ? h('section', {}, h('p', { class: 'status-ok' }, message)) : null,
    h('section', {}, h('h1', {}, 'Sign in'), form, h('p', { class: 'muted' }, 'New to AwardWise? ', h('a', { href: '#/register' }, 'Create an account'), '.')),
  );
}

function registerView() {
  setSignedOut();
  const form = h('form', { class: 'stack' },
    field('Your name', 'displayName', { required: true, maxlength: 200, autocomplete: 'name' }),
    field('Email', 'email', { type: 'email', required: true, autocomplete: 'email' }),
    field('Password (at least 12 characters)', 'password', { type: 'password', required: true, minlength: 12, autocomplete: 'new-password' }),
    h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Create account')));
  form.addEventListener('submit', submitting(form, async (input) => {
    const r = await api('POST', '/api/v1/identity/register', input);
    csrf = r.data.csrfToken;
    history.replaceState(null, '', sessionStorage.getItem(INVITE_KEY) ? '#/accept-invitation' : '#/account');
    await boot();
    flash('Account created. We sent you an email to confirm your address.');
  }));
  show(h('section', {}, h('h1', {}, 'Create an account'),
    h('p', { class: 'muted' }, 'Your AwardWise account belongs to you, not to an employer. You keep it if you change jobs.'),
    form, h('p', { class: 'muted' }, 'Already have an account? ', h('a', { href: '#/sign-in' }, 'Sign in'), '.')));
}

function forgotPasswordView() {
  const form = h('form', { class: 'stack' },
    field('Email', 'email', { type: 'email', required: true, autocomplete: 'email' }),
    h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Email me a reset link')));
  form.addEventListener('submit', submitting(form, async (input) => {
    const r = await api('POST', '/api/v1/identity/password-reset', input);
    show(h('section', {}, h('h1', {}, 'Check your email'), h('p', {}, r.data.message),
      h('p', { class: 'muted' }, 'The link works once and expires in 1 hour.'), h('p', {}, h('a', { href: '#/sign-in' }, 'Back to sign in'))));
  }));
  show(h('section', {}, h('h1', {}, 'Reset your password'), h('p', { class: 'muted' }, 'We will email you a link to choose a new password.'), form));
}

function resetPasswordView(token) {
  if (!token) {
    show(h('section', {}, h('h1', {}, 'Reset your password'), h('p', {}, 'This page needs the link from your email. '), h('a', { href: '#/forgot-password' }, 'Ask for a new link')));
    return;
  }
  const form = h('form', { class: 'stack' },
    field('New password (at least 12 characters)', 'newPassword', { type: 'password', required: true, minlength: 12, autocomplete: 'new-password' }),
    h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Set new password')));
  form.addEventListener('submit', submitting(form, async ({ newPassword }) => {
    await api('POST', '/api/v1/identity/password-reset/confirm', { token, newPassword });
    history.replaceState(null, '', '#/sign-in');
    signInView('Your password has been changed and you have been signed out everywhere. Sign in with your new password.');
  }));
  show(h('section', {}, h('h1', {}, 'Choose a new password'), h('p', { class: 'muted' }, 'Setting a new password signs you out on every device.'), form));
}

async function verifyEmailView(token) {
  if (!token) {
    show(h('section', {}, h('h1', {}, 'Confirm your email'), h('p', {}, 'This page needs the link from your email.')));
    return;
  }
  show(h('section', {}, h('p', { class: 'muted' }, 'Confirming…')));
  try {
    await api('POST', '/api/v1/identity/email-verification/confirm', { token });
    if (me) me.emailVerified = true;
    show(h('section', {}, h('h1', {}, 'Email address confirmed'), h('p', {}, 'Thank you. We can now email you about things that need your attention.'),
      h('p', {}, h('a', { href: me ? '#/notifications' : '#/sign-in' }, me ? 'Go to your notifications' : 'Sign in'))));
  } catch (err) {
    show(h('section', {}, h('h1', {}, 'We could not confirm your email'), h('p', {}, err.message),
      h('p', { class: 'muted' }, 'Sign in and ask for a new link from your account page.')));
  }
}

// ------------------------------------------------------------ notifications

async function refreshUnread() {
  try {
    const { data } = await api('GET', '/api/v1/notifications/summary');
    const el = document.getElementById('unread');
    el.textContent = data.unread > 99 ? '99+' : String(data.unread);
    el.hidden = data.unread === 0;
    document.title = data.unread ? `(${data.unread}) AwardWise Account` : 'AwardWise Account';
    return data.unread;
  } catch (err) {
    if (err.status === 401) signInView('Your session has ended. Sign in again.');
    return null;
  }
}

function notificationItem(n, onChange) {
  const link = safeLink(n.link);
  const open = async (e) => {
    e.preventDefault();
    if (!n.readAt) await api('POST', `/api/v1/notifications/${n.id}/read`).catch(() => {});
    location.href = link;
  };
  const toggle = h('button', { type: 'button', class: 'secondary', onclick: (e) => guarded(async () => {
    const { data } = await api('POST', `/api/v1/notifications/${n.id}/${n.readAt ? 'unread' : 'read'}`);
    Object.assign(n, data);
    onChange();
  }, e.currentTarget) }, n.readAt ? 'Mark unread' : 'Mark read');
  return h('li', { class: n.readAt ? 'read' : 'unread' },
    h('span', { class: 'dot', 'aria-hidden': 'true' }),
    h('div', {},
      h('div', { class: 'title' }, n.readAt ? null : h('span', { class: 'sr-only' }, 'Unread: '), n.title),
      h('p', { class: 'body' }, n.body),
      h('div', { class: 'meta' }, h('time', { datetime: n.createdAt, title: fmtTime(n.createdAt) }, relative(n.createdAt)))),
    h('div', { class: 'side' }, link ? h('a', { href: link, onclick: open }, 'Open') : null, toggle));
}

async function notificationsView() {
  let filter = sessionStorage.getItem('aw-board-filter') === 'all' ? 'all' : 'unread';
  let items = [];
  let nextCursor = null;
  const list = h('ul', { class: 'board' });
  const more = h('button', { type: 'button', class: 'secondary', hidden: true, onclick: (e) => guarded(() => load(true), e.currentTarget) }, 'Load more');
  const markAll = h('button', { type: 'button', class: 'secondary', onclick: (e) => guarded(async () => {
    const { data } = await api('POST', '/api/v1/notifications/read-all');
    flash(data.updated ? `Marked ${data.updated} as read.` : 'Nothing unread.');
    await load(false);
  }, e.currentTarget) }, 'Mark all as read');
  const tabs = h('div', { class: 'tabs', role: 'tablist' });

  function render() {
    tabs.replaceChildren(...[['unread', 'Unread'], ['all', 'All']].map(([key, label]) => h('button', {
      type: 'button', role: 'tab', 'aria-selected': String(filter === key),
      onclick: () => { filter = key; sessionStorage.setItem('aw-board-filter', key); guarded(() => load(false)); },
    }, label)));
    const visible = filter === 'unread' ? items.filter((n) => !n.readAt || n.keep) : items;
    list.replaceChildren(...(visible.length
      ? visible.map((n) => notificationItem(n, () => { if (filter === 'unread') n.keep = true; render(); refreshUnread(); }))
      : [h('li', { class: 'empty' }, filter === 'unread' ? 'You are all caught up.' : 'No notifications yet.')]));
    more.hidden = !nextCursor;
  }

  async function load(append) {
    const params = new URLSearchParams({ limit: '25' });
    if (filter === 'unread') params.set('unread', 'true');
    if (append && nextCursor) params.set('cursor', nextCursor);
    const r = await api('GET', `/api/v1/notifications?${params}`);
    items = append ? [...items, ...r.data] : r.data;
    nextCursor = r.meta.page.nextCursor;
    markAll.disabled = r.meta.unread === 0;
    render();
    refreshUnread();
  }

  await load(false);
  const prefs = await preferencesSection();
  show(h('h1', {}, 'Notifications'),
    me.emailVerified ? null : h('section', {}, h('p', { class: 'status-warn' }, 'Your email address is not confirmed yet, so we only notify you here. ', h('a', { href: '#/account' }, 'Confirm it'), '.')),
    h('section', {}, h('div', { class: 'actions' }, tabs, markAll), list, h('div', { class: 'actions' }, more)),
    prefs);
}

async function preferencesSection() {
  const { data } = await api('GET', '/api/v1/notifications/preferences');
  const rows = data.map((p) => {
    const box = h('input', { type: 'checkbox', checked: p.email, 'aria-label': `Email me: ${p.label}` });
    box.addEventListener('change', () => guarded(async () => {
      box.disabled = true;
      try {
        await api('PUT', `/api/v1/notifications/preferences/${encodeURIComponent(p.kind)}`, { email: box.checked });
        flash(box.checked ? 'You will be emailed about this.' : 'You will only see this here.');
      } catch (err) {
        box.checked = !box.checked;
        throw err;
      } finally {
        box.disabled = false;
      }
    }));
    return h('tr', {}, h('td', {}, p.label), h('td', {}, h('label', { class: 'check' }, box, 'Email')));
  });
  return h('section', { id: 'preferences' }, h('h2', {}, 'Email settings'),
    h('p', { class: 'muted' }, 'Everything appears on this board. Choose what is also emailed to you. Security emails (confirming your address, resetting your password) are always sent.'),
    rows.length ? h('table', { class: 'prefs' }, h('tbody', {}, rows)) : h('p', { class: 'muted' }, 'Nothing to configure yet.'));
}

// ------------------------------------------------------------ account

function accountView() {
  const verify = me.emailVerified
    ? h('p', { class: 'status-ok' }, 'Confirmed')
    : h('div', {}, h('p', { class: 'status-warn' }, 'Not confirmed. Until you confirm it, we will not email you notifications.'),
      h('button', { type: 'button', onclick: (e) => guarded(async () => {
        const r = await api('POST', '/api/v1/identity/email-verification');
        flash(r.data.alreadyVerified ? 'Your address is already confirmed.' : 'We sent a new confirmation link. Earlier links no longer work.');
      }, e.currentTarget) }, 'Email me a confirmation link'));
  const nameForm = h('form', { class: 'stack' },
    field('Your name', 'displayName', { required: true, maxlength: 200, value: me.displayName }),
    h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Save')));
  nameForm.addEventListener('submit', submitting(nameForm, async (input) => {
    const r = await api('PATCH', '/api/v1/identity/me', input);
    me = { ...me, ...r.data.user };
    document.getElementById('whoami').textContent = me.email;
    flash('Saved.');
  }));
  show(h('h1', {}, 'Account'),
    h('section', {}, h('h2', {}, 'Email address'), h('p', {}, me.email), verify),
    h('section', {}, h('h2', {}, 'Profile'), nameForm),
    h('section', {}, h('h2', {}, 'Password'), h('p', { class: 'muted' }, 'Forgotten it? Sign out and use “Forgot your password?”.')));
}

// ------------------------------------------------------------ employment (Milestone 007)

const badge = (status) => h('span', { class: `badge ${status}` }, status.replaceAll('_', ' '));
const fmtDate = (d) => (d ? new Date(`${d}T00:00:00`).toLocaleDateString('en-AU', { dateStyle: 'medium' }) : '—');
const FIELD_LABELS = { given_name: 'Given name', family_name: 'Family name', preferred_name: 'Preferred name', contact_email: 'Contact email', other: 'Something else' };
const INVITE_KEY = 'aw-invite';

function table(columns, rows, empty = 'None.') {
  if (!rows.length) return h('p', { class: 'muted' }, empty);
  return h('div', { class: 'table-wrap' }, h('table', { class: 'data' },
    h('thead', {}, h('tr', {}, columns.map((c) => h('th', {}, c.label)))),
    h('tbody', {}, rows.map((r) => h('tr', {}, columns.map((c) => h('td', {}, c.render(r))))))));
}

/** A button that opens a small inline form (no browser dialogs). */
function inlineAction(label, { fields = [], submitLabel = label, cls = 'secondary', onSubmit }) {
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
const noteField = (label, required) => () => h('label', {}, label, h('input', { name: 'note', required, maxlength: 2000 }));

// ---------- accepting an invitation

async function acceptInvitationView(token) {
  if (token) sessionStorage.setItem(INVITE_KEY, token);
  const pending = sessionStorage.getItem(INVITE_KEY);
  if (!pending) {
    show(h('section', {}, h('h1', {}, 'Accept an invitation'), h('p', {}, 'This page needs the link from the invitation email.')));
    return;
  }
  if (!me) {
    setSignedOut();
    show(h('section', {}, h('h1', {}, 'You have been invited'),
      h('p', {}, 'An employer invited you to connect your AwardWise account to their record of you. Sign in, or create an account, to accept.'),
      h('div', { class: 'actions' }, h('a', { href: '#/sign-in', class: 'button' }, 'Sign in'), h('a', { href: '#/register', class: 'button secondary' }, 'Create an account'))));
    return;
  }
  const accept = h('button', { type: 'button', onclick: (e) => guarded(async () => {
    try {
      const { data } = await api('POST', '/api/v1/me/invitations/accept', { token: pending });
      sessionStorage.removeItem(INVITE_KEY);
      flash(`Your claim was sent to ${data.organisationName}. They will confirm it's you.`);
      location.hash = '#/employers';
    } catch (err) {
      if (err.status === 400 || err.status === 409) sessionStorage.removeItem(INVITE_KEY);
      throw err;
    }
  }, e.currentTarget) }, 'Accept the invitation');
  show(h('section', {}, h('h1', {}, 'Accept the invitation'),
    h('p', {}, `You are signed in as ${me.email}. Accepting asks the employer to confirm that this account is yours.`),
    h('ul', {},
      h('li', {}, 'Until they confirm, they see nothing in your account, and you see nothing of theirs.'),
      h('li', {}, 'Once confirmed, you can see the employee record and employment details they hold about you.'),
      h('li', {}, 'They only ever see what you choose to share. Your account stays yours if you leave.')),
    h('div', { class: 'actions' }, accept, h('button', { type: 'button', class: 'link', onclick: () => { sessionStorage.removeItem(INVITE_KEY); location.hash = '#/notifications'; } }, 'Not now'))));
}

// ---------- the person's employers

function linkStatusText(l) {
  switch (l.status) {
    case 'claimed': return 'Waiting for the employer to confirm it is you.';
    case 'verified': return `Confirmed ${fmtTime(l.decidedAt)}.`;
    case 'rejected': return `Not confirmed: ${l.decisionNote}`;
    case 'withdrawn': return 'You withdrew this claim.';
    case 'ended': return l.closedByYou ? `You ended this link ${fmtTime(l.closedAt)}.` : `The employer ended this link: ${l.closeNote}`;
    default: return '';
  }
}

async function employersView() {
  const [{ data: links }, { data: requests }] = await Promise.all([api('GET', '/api/v1/me/employment-links'), api('GET', '/api/v1/me/change-requests')]);
  const sections = links.map((l) => {
    const leave = ['claimed', 'verified'].includes(l.status) ? inlineAction(l.status === 'claimed' ? 'Withdraw claim' : 'Leave this employer', {
      submitLabel: 'Yes, confirm', fields: [() => h('span', { class: 'muted' }, l.status === 'verified' ? 'They will stop seeing anything you shared. Your records stay yours.' : '')],
      onSubmit: async () => { await api('POST', `/api/v1/me/employment-links/${l.id}/leave`); flash('Done.'); await employersView(); },
    }) : null;
    const parts = [h('h2', {}, l.organisationName, ' ', badge(l.status)), h('p', { class: l.status === 'rejected' ? 'status-warn' : 'muted' }, linkStatusText(l))];
    if (l.employee) {
      const e = l.employee;
      parts.push(h('dl', { class: 'facts' },
        h('dt', {}, 'Name on record'), h('dd', {}, `${e.givenName} ${e.familyName}`), e.preferredName ? [h('dt', {}, 'Preferred name'), h('dd', {}, e.preferredName)] : null,
        h('dt', {}, 'Employee number'), h('dd', {}, e.employeeNumber ?? '—'), h('dt', {}, 'Contact email'), h('dd', {}, e.contactEmail ?? '—')));
      parts.push(h('h3', {}, 'Employment'), table([
        { label: 'Type', render: (x) => x.employmentType.replaceAll('_', ' ') }, { label: 'Engagement', render: (x) => x.engagement.replaceAll('_', ' ') },
        { label: 'Position', render: (x) => x.positionTitle ?? '—' }, { label: 'Started', render: (x) => fmtDate(x.startDate) }, { label: 'Ended', render: (x) => fmtDate(x.endDate) },
      ], l.employments, 'No employment recorded yet.'));
      const crForm = h('form', { class: 'stack' },
        h('label', {}, 'What should change', h('select', { name: 'field' }, Object.entries(FIELD_LABELS).map(([v, t]) => h('option', { value: v }, t)))),
        field('New value (leave empty for “Something else”)', 'proposedValue', { maxlength: 300 }),
        h('label', {}, 'Why', h('textarea', { name: 'reason', required: true, maxlength: 2000, rows: 3 })),
        h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Send request')));
      crForm.addEventListener('submit', submitting(crForm, async (input) => {
        await api('POST', `/api/v1/me/employment-links/${l.id}/change-requests`, { field: input.field, proposedValue: input.proposedValue || null, reason: input.reason });
        flash('Your request was sent. The current value stays until the employer accepts it.');
        await employersView();
      }));
      parts.push(h('details', {}, h('summary', {}, 'Ask for a correction'), crForm));
    }
    parts.push(h('div', { class: 'actions' }, leave));
    return h('section', {}, parts);
  });
  const crTable = table([
    { label: 'Asked', render: (c) => fmtTime(c.createdAt) },
    { label: 'Change', render: (c) => (c.field === 'other' ? 'Something else' : `${FIELD_LABELS[c.field]}: ${c.currentValue ?? '—'} → ${c.proposedValue ?? '—'}`) },
    { label: 'Reason', render: (c) => c.reason },
    { label: 'Status', render: (c) => [badge(c.status), c.resolutionNote ? h('div', { class: 'muted' }, c.resolutionNote) : null] },
    { label: '', render: (c) => (c.status === 'open' ? h('button', { type: 'button', class: 'secondary', onclick: (e) => guarded(async () => {
      await api('POST', `/api/v1/me/change-requests/${c.id}/withdraw`);
      await employersView();
    }, e.currentTarget) }, 'Withdraw') : null) },
  ], requests, 'You have not asked for any corrections.');
  show(h('h1', {}, 'Employers'),
    links.length ? sections : h('section', {}, h('p', {}, 'You are not connected to an employer yet. When an employer invites you, open the link in the email.')),
    h('section', {}, h('h2', {}, 'Correction requests'), crTable));
}

// ---------- the person's qualifications and evidence

async function recordsView() {
  const [{ data: quals }, { data: evidence }, { data: links }] = await Promise.all([
    api('GET', '/api/v1/me/qualifications'), api('GET', '/api/v1/me/evidence'), api('GET', '/api/v1/me/employment-links'),
  ]);
  const verified = links.filter((l) => l.status === 'verified');
  const qualTitle = (id) => quals.find((q) => q.id === id)?.title ?? null;

  const qForm = h('form', { class: 'grid' },
    field('Title', 'title', { required: true, maxlength: 200 }), field('Issued by', 'issuer', { maxlength: 200 }),
    field('Code (if any)', 'qualificationCode', { maxlength: 50 }), field('AQF level (1–10, if known)', 'aqfLevel', { type: 'number', min: 1, max: 10 }),
    field('Awarded', 'awardedOn', { type: 'date' }), field('Expires', 'expiresOn', { type: 'date' }),
    h('div', {}, h('button', { type: 'submit' }, 'Add qualification')));
  qForm.addEventListener('submit', submitting(qForm, async (input) => {
    const body = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== ''));
    if (body.aqfLevel) body.aqfLevel = Number(body.aqfLevel);
    await api('POST', '/api/v1/me/qualifications', body);
    flash('Qualification added.');
    await recordsView();
  }));

  const fileInput = h('input', { type: 'file', name: 'file', required: true, accept: 'application/pdf,image/png,image/jpeg,text/plain' });
  const eForm = h('form', { class: 'grid' },
    field('Description', 'description', { required: true, maxlength: 500 }),
    h('label', {}, 'For qualification (optional)', h('select', { name: 'qualificationId' }, h('option', { value: '' }, '—'), quals.map((q) => h('option', { value: q.id }, q.title)))),
    h('label', {}, 'File (PDF, PNG, JPEG or text)', fileInput),
    h('div', {}, h('button', { type: 'submit' }, 'Upload')));
  eForm.addEventListener('submit', submitting(eForm, async (input) => {
    const file = fileInput.files[0];
    if (!file) throw new Error('Choose a file.');
    const params = new URLSearchParams({ description: input.description });
    if (input.qualificationId) params.set('qualificationId', input.qualificationId);
    const res = await fetch(`/api/v1/me/evidence?${params}`, {
      method: 'POST', credentials: 'same-origin', body: file,
      headers: { accept: 'application/json', 'x-csrf-token': csrf, 'content-type': file.type || 'application/octet-stream', 'x-filename': encodeURIComponent(file.name) },
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new Error(res.status === 413 ? 'The file is too large.' : errorText(json, res.status));
    flash('Evidence uploaded. Nobody else can see it unless you share it.');
    await recordsView();
  }));

  const evidenceRows = evidence.map((ev) => {
    const active = ev.shares.filter((s) => !s.revokedAt);
    const shareControl = verified.length ? inlineAction('Share…', {
      submitLabel: 'Share',
      fields: [() => h('label', {}, 'With', h('select', { name: 'linkId' }, verified.map((l) => h('option', { value: l.id }, l.organisationName))))],
      onSubmit: async ({ linkId }) => { await api('POST', `/api/v1/me/evidence/${ev.id}/shares`, { linkId }); flash('Shared.'); await recordsView(); },
    }) : null;
    return h('li', {},
      h('div', {}, h('strong', {}, ev.description), qualTitle(ev.qualificationId) ? h('span', { class: 'muted' }, ` · ${qualTitle(ev.qualificationId)}`) : null,
        h('div', { class: 'muted' }, `${ev.filename ?? 'file'} · ${(ev.byteSize / 1024).toFixed(1)} KB · uploaded ${fmtTime(ev.uploadedAt)}`),
        active.length
          ? h('div', {}, 'Shared with: ', active.map((s) => h('span', { class: 'share' }, s.organisationName, s.effective ? '' : ' (not in effect)', ' ',
            h('button', { type: 'button', class: 'link', onclick: (e) => guarded(async () => { await api('POST', `/api/v1/me/evidence-shares/${s.id}/revoke`); await recordsView(); }, e.currentTarget) }, 'stop sharing'))))
          : h('div', { class: 'muted' }, 'Not shared.')),
      h('div', { class: 'actions' },
        h('a', { href: `/api/v1/me/evidence/${ev.id}/content`, target: '_blank', rel: 'noopener' }, 'Open'), shareControl,
        inlineAction('Archive', { submitLabel: 'Yes, archive', fields: [() => h('span', { class: 'muted' }, 'It will stop being shared.')],
          onSubmit: async () => { await api('POST', `/api/v1/me/evidence/${ev.id}/archive`); await recordsView(); } })));
  });

  show(h('h1', {}, 'My records'),
    h('p', { class: 'muted' }, 'These belong to you, not to an employer. They stay with you if you change jobs. AwardWise does not check them.'),
    h('section', {}, h('h2', {}, 'Qualifications'), table([
      { label: 'Title', render: (q) => q.title }, { label: 'Issued by', render: (q) => q.issuer ?? '—' }, { label: 'AQF', render: (q) => q.aqfLevel ?? '—' },
      { label: 'Awarded', render: (q) => fmtDate(q.awardedOn) }, { label: 'Expires', render: (q) => fmtDate(q.expiresOn) },
      { label: '', render: (q) => h('button', { type: 'button', class: 'link', onclick: (e) => guarded(async () => { await api('POST', `/api/v1/me/qualifications/${q.id}/archive`); await recordsView(); }, e.currentTarget) }, 'Archive') },
    ], quals, 'No qualifications yet.'), h('details', {}, h('summary', {}, 'Add a qualification'), qForm)),
    h('section', {}, h('h2', {}, 'Evidence'),
      verified.length ? null : h('p', { class: 'muted' }, 'You can share evidence once an employer has confirmed your link.'),
      evidence.length ? h('ul', { class: 'items' }, evidenceRows) : h('p', { class: 'muted' }, 'No evidence yet.'),
      h('details', {}, h('summary', {}, 'Upload evidence'), eForm)));
}

// ---------- the employer's view of one organisation

async function organisationView(orgId) {
  const O = `/api/v1/organisations/${orgId}`;
  const get = (p) => api('GET', `${O}${p}`).then((r) => r.data, (err) => (err.status === 403 ? null : Promise.reject(err)));
  const [org, links, requests, employees, invitations, shared] = await Promise.all([
    api('GET', O).then((r) => r.data), get('/employment-links'), get('/change-requests?status=open'), get('/employees?limit=200'), get('/invitations'), get('/shared-evidence'),
  ]);
  if (links === null) {
    show(h('h1', {}, org.tradingName ?? org.legalName), h('section', {}, h('p', {}, 'Your role cannot see employee records here.')));
    return;
  }
  const reload = () => organisationView(orgId);
  const decide = (l, action, label, needsNote) => inlineAction(label, {
    cls: action === 'verify' ? '' : 'secondary', submitLabel: label,
    fields: [noteField(needsNote ? 'Reason (shown to the person)' : 'Note (optional)', needsNote)],
    onSubmit: async ({ note }) => { await api('POST', `${O}/employment-links/${l.id}/${action}`, { note: note || null }); flash('Done.'); await reload(); },
  });
  const claimed = links.filter((l) => l.status === 'claimed');
  const byEmployee = new Map();
  for (const l of links) if (['claimed', 'verified'].includes(l.status)) byEmployee.set(l.employeeId, l);
  const openInvite = new Map();
  for (const i of invitations ?? []) if (['sending', 'sent'].includes(i.status) && !openInvite.has(i.employeeId)) openInvite.set(i.employeeId, i);

  show(h('h1', {}, org.tradingName ?? org.legalName),
    h('section', {}, h('h2', {}, 'Claims to decide'),
      h('p', { class: 'muted' }, 'Someone accepted an invitation. Check the account belongs to the right person before you verify. Nobody can verify their own claim.'),
      table([
        { label: 'Employee record', render: (l) => `${l.employee.givenName} ${l.employee.familyName}` },
        { label: 'Claimed by', render: (l) => [l.claimant.displayName, h('div', { class: 'muted' }, l.claimant.email, l.claimant.emailVerified ? ' (confirmed)' : ' (not confirmed)')] },
        { label: 'When', render: (l) => fmtTime(l.claimedAt) },
        { label: '', render: (l) => (l.userId === me.id ? h('span', { class: 'muted' }, 'Your own claim: another member must decide.') : [decide(l, 'verify', 'Verify', false), ' ', decide(l, 'reject', 'Reject', true)]) },
      ], claimed, 'No claims are waiting.')),
    h('section', {}, h('h2', {}, 'Correction requests'), table([
      { label: 'From', render: (c) => c.requester?.displayName ?? '—' },
      { label: 'Change', render: (c) => (c.field === 'other' ? 'Something else' : [FIELD_LABELS[c.field], h('div', {}, h('span', { class: 'diff-from' }, c.currentValue ?? '—'), ' → ', h('span', { class: 'diff-to' }, c.proposedValue ?? '—'))]) },
      { label: 'Reason', render: (c) => c.reason },
      { label: '', render: (c) => (c.requestedBy === me.id ? h('span', { class: 'muted' }, 'Your own request.') : [
        inlineAction(c.field === 'other' ? 'Mark resolved' : 'Accept and apply', { cls: '', fields: [noteField('Note (optional)', false)],
          onSubmit: async ({ note }) => { await api('POST', `${O}/change-requests/${c.id}/accept`, { note: note || null }); flash('Accepted.'); await reload(); } }), ' ',
        inlineAction('Decline', { fields: [noteField('Reason (shown to the person)', true)],
          onSubmit: async ({ note }) => { await api('POST', `${O}/change-requests/${c.id}/decline`, { note }); flash('Declined.'); await reload(); } }),
      ]) },
    ], requests ?? [], 'No open requests.')),
    h('section', {}, h('h2', {}, 'Employees'), table([
      { label: 'Name', render: (e) => `${e.givenName} ${e.familyName}` },
      { label: 'Contact email', render: (e) => e.contactEmail ?? '—' },
      { label: 'AwardWise account', render: (e) => {
        const l = byEmployee.get(e.id);
        if (l) return [badge(l.status), ' ', l.claimant.displayName, l.status === 'verified' && l.userId !== me.id ? [' ', decide(l, 'end', 'End link', true)] : null];
        const inv = openInvite.get(e.id);
        return inv ? [badge('invited'), h('span', { class: 'muted' }, ` ${inv.email}, ${inv.status === 'sent' ? `expires ${fmtTime(inv.expiresAt)}` : 'sending'}`)] : h('span', { class: 'muted' }, 'Not connected');
      } },
      { label: '', render: (e) => (byEmployee.has(e.id) ? null : inlineAction(openInvite.has(e.id) ? 'Re-send' : 'Invite', {
        submitLabel: 'Send invitation', fields: [() => h('label', {}, 'Email', h('input', { name: 'email', type: 'email', required: true, value: e.contactEmail ?? '' }))],
        onSubmit: async ({ email }) => { await api('POST', `${O}/employees/${e.id}/invitations`, { email }); flash(`Invitation sent to ${email}.`); await reload(); },
      })) },
    ], employees ?? [], 'No employee records yet.')),
    h('section', {}, h('h2', {}, 'Evidence shared with you'),
      h('p', { class: 'muted' }, 'Visible only while the person keeps it shared and their link is verified. Opening a file is recorded in the audit log.'),
      table([
        { label: 'From', render: (s) => s.ownerName },
        { label: 'Evidence', render: (s) => [s.evidence.description, s.qualification ? h('div', { class: 'muted' }, s.qualification.title) : null] },
        { label: 'Shared', render: (s) => fmtTime(s.sharedAt) },
        { label: '', render: (s) => h('a', { href: `${O}/shared-evidence/${s.shareId}/content`, target: '_blank', rel: 'noopener' }, 'Open') },
      ], shared ?? [], 'Nothing shared.')));
}

// ------------------------------------------------------------ router

const PUBLIC = {
  'sign-in': () => signInView(),
  register: () => registerView(),
  'forgot-password': () => forgotPasswordView(),
  'reset-password': () => resetPasswordView(takeToken('reset-password')),
  'verify-email': () => verifyEmailView(takeToken('verify-email')),
  'accept-invitation': () => acceptInvitationView(takeToken('accept-invitation')),
};
const PRIVATE = {
  notifications: () => notificationsView(),
  account: () => accountView(),
  employers: () => employersView(),
  records: () => recordsView(),
};

async function route() {
  const name = (location.hash.replace(/^#\//, '').split('?')[0]) || 'notifications';
  flashEl.replaceChildren();
  try {
    if (PUBLIC[name]) return await PUBLIC[name]();
    if (!me) return signInView();
    if (PRIVATE[name]) return await PRIVATE[name]();
    const org = /^organisations\/([0-9a-f-]{36})$/.exec(name);
    if (org) return await organisationView(org[1]);
    location.hash = '#/notifications';
  } catch (err) {
    if (err.status === 401) return signInView('Your session has ended. Sign in again.');
    flash(err.message, 'error');
  }
}

async function boot() {
  try {
    const r = await api('GET', '/api/v1/identity/me');
    me = r.data.user;
    csrf = r.data.csrfToken;
    document.getElementById('whoami').textContent = me.email;
    document.getElementById('nav-admin').hidden = !r.data.platformRole;
    document.getElementById('nav-orgs').replaceChildren(...r.data.organisations.map((o) => h('a', { href: `#/organisations/${o.id}` }, o.tradingName ?? o.legalName)));
    document.getElementById('nav').hidden = false;
    refreshUnread();
    clearInterval(pollTimer);
    pollTimer = setInterval(() => { if (document.visibilityState === 'visible') refreshUnread(); }, 60_000);
  } catch (err) {
    if (err.status !== 401) flash(err.message, 'error');
    setSignedOut();
  }
  await route();
}

document.getElementById('logout').addEventListener('click', () => guarded(async () => {
  await api('POST', '/api/v1/identity/logout');
  history.replaceState(null, '', '#/sign-in');
  signInView('You have signed out.');
}));
window.addEventListener('hashchange', route);
boot();
