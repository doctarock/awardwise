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
    err.code = json?.error?.code;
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

async function signedIn() {
  const next = sessionStorage.getItem(INVITE_KEY) ? '#/accept-invitation' : '#/notifications';
  if (!location.hash || location.hash.startsWith('#/sign-in') || next !== '#/notifications') history.replaceState(null, '', next);
  await boot();
}

/** The password was right; the account also needs a code (ADR-0032). */
function secondFactorView() {
  const form = h('form', { class: 'stack' },
    field('Code from your authenticator app', 'code', { required: true, autocomplete: 'one-time-code', inputmode: 'numeric', maxlength: 20, autofocus: true }),
    h('p', { class: 'muted' }, 'Lost your phone? Enter one of your recovery codes instead.'),
    h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Continue'),
      h('button', { type: 'button', class: 'secondary', onclick: (e) => guarded(async () => {
        await api('POST', '/api/v1/identity/logout').catch(() => {});
        signInView();
      }, e.currentTarget) }, 'Cancel')));
  form.addEventListener('submit', submitting(form, async ({ code }) => {
    const r = await api('POST', '/api/v1/identity/second-factor/verify', { code });
    csrf = r.data.csrfToken;
    await signedIn();
    if (r.data.method === 'recovery') {
      flash(`You used a recovery code. ${r.data.recoveryCodesLeft} left. Make new ones under Account if you are running low.`, r.data.recoveryCodesLeft < 3 ? 'error' : 'ok');
    }
  }));
  show(h('section', {}, h('h1', {}, 'Two-step verification'), form));
  form.querySelector('input').focus();
}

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
    if (r.data.secondFactorRequired) return secondFactorView();
    await signedIn();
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
  // The answer is the same whether or not the address has an account (ADR-0036); the email says which.
  form.addEventListener('submit', submitting(form, async (input) => {
    const r = await api('POST', '/api/v1/identity/register', input);
    show(h('section', {}, h('h1', {}, 'Check your email'),
      h('p', {}, `We sent an email to ${r.data.email}. Open the link in it to finish creating your account.`),
      h('p', { class: 'muted' }, `The link works once and expires in ${r.data.linkExpiresInHours} hours. If the address already has an AwardWise account, the email says so instead, and you can sign in or reset your password.`),
      sessionStorage.getItem(INVITE_KEY) ? h('p', {}, 'Once your account is ready, open the invitation link from your employer again to accept it.') : null,
      h('p', {}, h('a', { href: '#/sign-in' }, 'Back to sign in'))));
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

/** The link from the sign-up email (ADR-0036). A button, so a mail scanner opening the link creates nothing. */
function finishRegistrationView(token) {
  setSignedOut();
  if (!token) {
    show(h('section', {}, h('h1', {}, 'Finish creating your account'), h('p', {}, 'This page needs the link from your email. '), h('a', { href: '#/register' }, 'Sign up again')));
    return;
  }
  const button = h('button', { type: 'button', onclick: (e) => guarded(async () => {
    try {
      const r = await api('POST', '/api/v1/identity/register/complete', { token });
      csrf = r.data.csrfToken;
      history.replaceState(null, '', sessionStorage.getItem(INVITE_KEY) ? '#/accept-invitation' : '#/account');
      await boot();
      flash('Your account is ready.');
    } catch (err) {
      if (err.status !== 400) throw err;
      show(h('section', {}, h('h1', {}, 'We could not create your account'), h('p', {}, err.message),
        h('p', { class: 'muted' }, 'If you already have an account, sign in or reset your password.'),
        h('div', { class: 'actions' }, h('a', { href: '#/sign-in', class: 'button' }, 'Sign in'), h('a', { href: '#/register', class: 'button secondary' }, 'Sign up again'))));
    }
  }, e.currentTarget) }, 'Create my account');
  show(h('section', {}, h('h1', {}, 'Finish creating your account'),
    h('p', {}, 'Your email address is confirmed by this link. Create the account to sign in.'),
    h('div', { class: 'actions' }, button)));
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

/** Two-step verification on the account page (ADR-0032). */
function secondFactorSection() {
  const sf = me.secondFactor;
  const section = h('section', { id: 'two-step' }, h('h2', {}, 'Two-step verification'));
  const reload = async () => { await boot(); location.hash = '#/account'; };
  if (!sf.enabled) {
    const form = h('form', { class: 'stack' },
      field('Your password', 'password', { type: 'password', required: true, autocomplete: 'current-password' }),
      h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Turn on two-step verification')));
    form.addEventListener('submit', submitting(form, async (input) => {
      const { data } = await api('POST', '/api/v1/identity/second-factor/setup', input);
      const confirm = h('form', { class: 'stack' },
        field('Code shown in the app', 'code', { required: true, autocomplete: 'one-time-code', inputmode: 'numeric', maxlength: 10 }),
        h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Turn on')));
      confirm.addEventListener('submit', submitting(confirm, async ({ code }) => {
        const r = await api('POST', '/api/v1/identity/second-factor/confirm', { code });
        csrf = r.data.csrfToken;
        section.replaceChildren(h('h2', {}, 'Two-step verification is on'),
          h('p', {}, 'Save these recovery codes somewhere safe, such as a password manager. Each works once, if you lose your phone. They are not shown again.'),
          h('ul', { class: 'codes' }, r.data.recoveryCodes.map((c) => h('li', {}, h('code', {}, c)))),
          h('p', { class: 'muted' }, 'You have been signed out on your other devices.'),
          h('div', { class: 'actions' }, h('button', { type: 'button', onclick: () => guarded(reload) }, 'I have saved them')));
      }));
      section.replaceChildren(h('h2', {}, 'Set up your authenticator app'),
        h('ol', {},
          h('li', {}, 'In an authenticator app (for example Google Authenticator, Microsoft Authenticator or 1Password), add an account and choose to enter a setup key.'),
          h('li', {}, 'Enter this key: ', h('code', { class: 'secret' }, data.secret.match(/.{1,4}/g).join(' ')), ' ', h('a', { href: data.otpauthUri }, 'or open it in the app on this device'), '.'),
          h('li', {}, 'Enter the six-digit code the app shows.')),
        confirm);
      confirm.querySelector('input').focus();
    }));
    section.append(
      h('p', {}, 'Signing in will also need a code from an app on your phone, so your password alone is not enough.'),
      me.staffNeedsSecondFactor ? h('p', { class: 'status-warn' }, 'Your AwardWise staff role needs this. Staff pages stay closed until it is on.') : null,
      form);
    return section;
  }
  const codesForm = h('form', { class: 'stack' },
    field('Code from your app', 'code', { required: true, autocomplete: 'one-time-code', maxlength: 20 }),
    h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'secondary' }, 'Make new recovery codes')));
  codesForm.addEventListener('submit', submitting(codesForm, async (input) => {
    const r = await api('POST', '/api/v1/identity/second-factor/recovery-codes', input);
    section.replaceChildren(h('h2', {}, 'New recovery codes'),
      h('p', {}, 'Your old recovery codes no longer work. Save these; they are not shown again.'),
      h('ul', { class: 'codes' }, r.data.recoveryCodes.map((c) => h('li', {}, h('code', {}, c)))),
      h('div', { class: 'actions' }, h('button', { type: 'button', onclick: () => guarded(reload) }, 'I have saved them')));
  }));
  const offForm = h('form', { class: 'stack' },
    field('Your password', 'password', { type: 'password', required: true, autocomplete: 'current-password' }),
    field('Code from your app, or a recovery code', 'code', { required: true, autocomplete: 'one-time-code', maxlength: 20 }),
    h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'danger' }, 'Turn off two-step verification')));
  offForm.addEventListener('submit', submitting(offForm, async (input) => {
    await api('POST', '/api/v1/identity/second-factor/disable', input);
    flash('Two-step verification is off. Your password alone signs you in.');
    await reload();
  }));
  section.append(
    h('p', { class: 'status-ok' }, `On since ${fmtTime(sf.enabledAt)}. ${plural(sf.recoveryCodesLeft, 'recovery code')} left.`),
    sf.recoveryCodesLeft < 3 ? h('p', { class: 'status-warn' }, 'You are running low on recovery codes. Make new ones.') : null,
    h('details', {}, h('summary', {}, 'Recovery codes'), codesForm),
    h('details', {}, h('summary', {}, 'Turn it off'), me.platformRole ? h('p', { class: 'status-warn' }, 'Your staff pages will close until you turn it on again.') : null, offForm));
  return section;
}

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
    h('section', {}, h('h2', {}, 'Password'), h('p', { class: 'muted' }, 'Forgotten it? Sign out and use “Forgot your password?”.')),
    secondFactorSection(),
    h('section', {}, h('h2', {}, 'Your data'),
      h('p', {}, h('a', { href: '/api/v1/me/reports/my-records.json', download: '' }, 'Download all your records'), ' (JSON). Open your evidence files from ', h('a', { href: '/my/#/records' }, 'My work'), '.'),
      h('p', {}, h('a', { href: '#/close-account' }, 'Close your account'))));
}

const list = (items) => h('ul', {}, items.filter(Boolean).map((t) => h('li', {}, t)));
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What closing does is decided by the API; this page says it in full before asking. */
async function closeAccountView() {
  const { data: p } = await api('GET', '/api/v1/identity/closure');
  const named = (outcome) => p.organisations.filter((o) => o.outcome === outcome).map((o) => o.name);
  if (!p.canClose) {
    show(h('section', {}, h('h1', {}, 'Close your account'), h('p', { class: 'status-warn' }, 'You cannot close your account yet.'),
      list([
        ...p.organisations.filter((o) => o.outcome === 'needs_owner').map((o) => [`You are the only owner of ${o.name}. Make someone else an owner first, under `,
          h('a', { href: `/portal/#/o/${o.id}/members` }, 'Users and roles'), '.']),
        p.staffRole && 'Your account has an AwardWise staff role. Ask for the role to be removed first.',
      ]),
      h('p', {}, h('a', { href: '#/account' }, 'Back to your account'))));
    return;
  }
  const form = h('form', { class: 'stack' },
    field('Your password', 'password', { type: 'password', required: true, autocomplete: 'current-password' }),
    me.secondFactor.enabled ? field('Code from your authenticator app, or a recovery code', 'code', { required: true, autocomplete: 'one-time-code', maxlength: 20 }) : null,
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'understood', required: true }), 'I understand that this cannot be undone'),
    h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'danger' }, 'Close my account'), h('a', { href: '#/account' }, 'Keep my account')));
  form.addEventListener('submit', submitting(form, async ({ password, code }) => {
    await api('POST', '/api/v1/identity/closure', code ? { password, code } : { password });
    sessionStorage.clear();
    setSignedOut();
    history.replaceState(null, '', '#/sign-in');
    show(h('section', {}, h('h1', {}, 'Your account is closed'), h('p', {}, 'You have been signed out everywhere, and your personal records have been erased. Your evidence files are being deleted now.')));
  }));
  show(h('h1', {}, 'Close your account'),
    h('section', {}, h('h2', {}, 'Before you go'),
      h('p', {}, h('a', { href: '/api/v1/me/reports/my-records.json', download: '' }, 'Download all your records'), p.erased.evidence ? [', and open ', h('a', { href: '/my/#/records' }, 'your evidence files'), ' to save the ones you want'] : null, '. You cannot get them afterwards.')),
    h('section', {}, h('h2', {}, 'What is erased'), list([
      `Your ${p.nameKept ? '' : 'name, '}email address, password, sign-in details, notifications and settings.`,
      p.erased.qualifications > 0 && `${plural(p.erased.qualifications, 'qualification')} you recorded.`,
      p.erased.evidence > 0 && `${plural(p.erased.evidence, 'evidence file')}. Employers can no longer open anything you shared.`,
      ...named('close').map((name) => `${name} closes: you are its only member and it has no employee records.`),
    ])),
    h('section', {}, h('h2', {}, 'What stays'), list([
      ...p.employers.map((e) => (e.status === 'verified' ? `${e.name} keeps its own records of you, including anything you asked or told it here. You can no longer see them in AwardWise.` : `Your claim with ${e.name} is withdrawn.`)),
      p.leftOpen.disputes + p.leftOpen.corrections > 0 && `${plural(p.leftOpen.disputes + p.leftOpen.corrections, 'correction or dispute', 'corrections or disputes')} you left open. The employer can still answer, but you will not see the answer here.`,
      ...named('leave').map((name) => `${name} carries on without you.`),
      p.nameKept && 'Your name, on what you did for an organisation, so that its records still make sense.',
      'A security log of sign-ins and account changes, without your name, email or network address.',
      `Copies in our encrypted backups, which are normally deleted after ${plural(p.backupRetentionDays, 'day')}. They are only used to recover from a failure.`,
    ])),
    h('section', {}, h('h2', {}, 'Close it'), form));
}

// ------------------------------------------------------------ employment (Milestone 007)

const INVITE_KEY = 'aw-invite';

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
      location.assign('/my/#/employers');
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

// ---------- the person's employers, records, requests and disputes
// These moved to the employee portal (/my/, Milestone 012); old links redirect.

// ------------------------------------------------------------ router

const PUBLIC = {
  'sign-in': () => signInView(),
  register: () => registerView(),
  'finish-registration': () => finishRegistrationView(takeToken('finish-registration')),
  'forgot-password': () => forgotPasswordView(),
  'reset-password': () => resetPasswordView(takeToken('reset-password')),
  'verify-email': () => verifyEmailView(takeToken('verify-email')),
  'accept-invitation': () => acceptInvitationView(takeToken('accept-invitation')),
};
const PRIVATE = {
  notifications: () => notificationsView(),
  account: () => accountView(),
  'close-account': () => closeAccountView(),
  employers: () => location.replace('/my/#/employers'),
  records: () => location.replace('/my/#/records'),
};

async function route() {
  const name = (location.hash.replace(/^#\//, '').split('?')[0]) || 'notifications';
  flashEl.replaceChildren();
  try {
    if (PUBLIC[name]) return await PUBLIC[name]();
    if (!me) return signInView();
    if (PRIVATE[name]) return await PRIVATE[name]();
    // The employer's view moved to the employer portal (Milestone 011).
    const org = /^organisations\/([0-9a-f-]{36})$/.exec(name);
    if (org) { location.replace(`/portal/#/o/${org[1]}/dashboard`); return undefined; }
    location.hash = '#/notifications';
  } catch (err) {
    if (err.status === 401) return signInView('Your session has ended. Sign in again.');
    flash(err.message, 'error');
  }
}

async function boot() {
  try {
    const r = await api('GET', '/api/v1/identity/me');
    me = { ...r.data.user, secondFactor: r.data.secondFactor, platformRole: r.data.platformRole, staffNeedsSecondFactor: r.data.staffNeedsSecondFactor };
    csrf = r.data.csrfToken;
    document.getElementById('whoami').textContent = me.email;
    document.getElementById('nav-admin').hidden = !r.data.platformRole;
    document.getElementById('nav-orgs').replaceChildren(...r.data.organisations.length ? [h('a', { href: '/portal/' }, 'Employer portal')] : []);
    document.getElementById('nav').hidden = false;
    refreshUnread();
    clearInterval(pollTimer);
    pollTimer = setInterval(() => { if (document.visibilityState === 'visible') refreshUnread(); }, 60_000);
  } catch (err) {
    // A session waiting for its second factor (after a reload) starts again at the password.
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
