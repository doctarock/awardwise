// AwardWise knowledgebase administration (vanilla JS, no build step).
// All DOM is built with textContent / attributes — never innerHTML with data —
// so content extracted from sources cannot inject markup.

const app = document.getElementById('app');
const flashEl = document.getElementById('flash');
let csrf = null;
let me = null;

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

/** Replace the page content. Skips null/undefined/false/0 so optional sections never render as text. */
function show(...children) {
  app.replaceChildren(...children.flat().filter((c) => c !== null && c !== undefined && c !== false && c !== 0 && c !== ''));
}

/** Staff can't read other users' profiles, so people are shown as "you" or a short id. */
const who = (userId) => (!userId ? '—' : userId === me?.id ? 'you' : `user ${userId.slice(0, 8)}`);

function flash(message, kind = 'ok') {
  flashEl.replaceChildren(h('div', { class: `msg ${kind}` }, message));
  if (kind === 'ok') setTimeout(() => flashEl.replaceChildren(), 4000);
}

function errorText(body, status) {
  const e = body?.error;
  if (!e) return `Request failed (${status})`;
  const details = Array.isArray(e.details) ? e.details.map((d) => `${d.field ?? ''} ${d.message}`.trim()).slice(0, 8).join('; ') : '';
  const report = e.details?.errors ? e.details.errors.join('; ') : '';
  return [e.message, details, report].filter(Boolean).join(' — ');
}

async function api(method, path, body, { raw, contentType, headers = {} } = {}) {
  const init = { method, headers: { accept: 'application/json', ...headers }, credentials: 'same-origin' };
  if (method !== 'GET' && csrf) init.headers['x-csrf-token'] = csrf;
  if (raw !== undefined) {
    init.body = raw;
    init.headers['content-type'] = contentType;
  } else if (body !== undefined) {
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

const badge = (status) => h('span', { class: `badge ${status}` }, status.replaceAll('_', ' '));
const fmtDate = (d) => d ?? '—';
const fmtTime = (t) => (t ? new Date(t).toLocaleString('en-AU') : '—');

function table(columns, rows) {
  if (!rows.length) return h('p', { class: 'muted' }, 'None yet.');
  return h('div', { class: 'table-wrap' },
    h('table', {},
      h('thead', {}, h('tr', {}, columns.map((c) => h('th', {}, c.label)))),
      h('tbody', {}, rows.map((r) => h('tr', {}, columns.map((c) => h('td', { class: c.num ? 'num' : null }, c.render(r))))))));
}

function formData(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name || el.type === 'submit') continue;
    if (el.type === 'checkbox') out[el.name] = el.checked;
    else if (el.value !== '') out[el.name] = el.value;
  }
  return out;
}

function field(label, name, attrs = {}) {
  return h('label', {}, label, h('input', { name, ...attrs }));
}

function select(label, name, options, attrs = {}) {
  return h('label', {}, label, h('select', { name, ...attrs }, options.map(([v, t]) => h('option', { value: v }, t))));
}

async function guarded(fn) {
  try {
    await fn();
  } catch (err) {
    flash(err.message, 'error');
  }
}

// ------------------------------------------------------------ auth

function loginView() {
  document.getElementById('nav').hidden = true;
  const form = h('form', { class: 'grid', onsubmit: (e) => {
    e.preventDefault();
    guarded(async () => {
      const r = await api('POST', '/api/v1/identity/login', formData(form));
      csrf = r.data.csrfToken;
      if (r.data.secondFactorRequired) {
        show(h('section', {}, h('h1', {}, 'Two-step verification'), secondFactorStep(boot)));
        return;
      }
      await boot();
    });
  } },
  field('Email', 'email', { type: 'email', required: true, autocomplete: 'username' }),
  field('Password', 'password', { type: 'password', required: true, autocomplete: 'current-password' }),
  h('button', { type: 'submit' }, 'Sign in'));
  show(h('section', {}, h('h1', {}, 'Sign in'), h('p', { class: 'muted' }, 'AwardWise staff accounts only.'), form));
}

document.getElementById('logout').addEventListener('click', () => guarded(async () => {
  await api('POST', '/api/v1/identity/logout');
  csrf = null;
  loginView();
}));

// ------------------------------------------------------------ sources

async function sourcesView() {
  const { data } = await api('GET', '/api/v1/admin/sources');
  const form = h('form', { class: 'grid', onsubmit: (e) => {
    e.preventDefault();
    guarded(async () => {
      const body = formData(form);
      body.isSynthetic = Boolean(body.isSynthetic);
      await api('POST', '/api/v1/admin/sources', body);
      flash('Source registered.');
      route();
    });
  } },
  field('Key', 'key', { required: true, placeholder: 'fwc-mapd', pattern: '[a-z0-9][a-z0-9_\\-]{1,62}' }),
  field('Name', 'name', { required: true }),
  field('Authority', 'authority', { required: true, placeholder: 'Fair Work Commission' }),
  select('Kind', 'kind', [['api', 'API'], ['website', 'Website'], ['document', 'Document'], ['manual', 'Manual entry']]),
  field('Base URL', 'baseUrl', { type: 'url' }),
  field('Licence', 'licence'),
  field('Terms URL', 'termsUrl', { type: 'url' }),
  field('Terms reviewed on', 'termsReviewedOn', { type: 'date' }),
  h('label', {}, 'Synthetic test data', h('input', { type: 'checkbox', name: 'isSynthetic' })),
  h('button', { type: 'submit' }, 'Register source'));

  show(
    h('h1', {}, 'Legal sources'),
    h('section', {}, table([
      { label: 'Name', render: (s) => h('a', { href: `#/sources/${s.id}` }, s.name) },
      { label: 'Key', render: (s) => h('code', {}, s.key) },
      { label: 'Authority', render: (s) => s.authority },
      { label: 'Kind', render: (s) => s.kind },
      { label: 'Licence', render: (s) => s.licence ?? '—' },
      { label: 'Terms reviewed', render: (s) => fmtDate(s.termsReviewedOn) },
      { label: '', render: (s) => (s.isSynthetic ? badge('synthetic') : '') },
    ], data)),
    h('section', {}, h('h2', {}, 'Register a source'), form),
  );
}

async function sourceView(id) {
  const [{ data: sources }, { data: docs }, { data: parsers }] = await Promise.all([
    api('GET', '/api/v1/admin/sources'), api('GET', `/api/v1/admin/sources/${id}/documents`), api('GET', `${IA}/parsers`),
  ]);
  const source = sources.find((s) => s.id === id);
  if (!source) throw new Error('Source not found');
  const fileInput = h('input', { type: 'file', name: 'file', required: true });
  const form = h('form', { class: 'grid', onsubmit: (e) => {
    e.preventDefault();
    guarded(async () => {
      const file = fileInput.files[0];
      if (!file) return;
      const f = formData(form);
      const headers = { 'x-filename': encodeURIComponent(file.name) };
      if (f.sourceUri) headers['x-source-uri'] = encodeURIComponent(f.sourceUri);
      if (f.title) headers['x-document-title'] = encodeURIComponent(f.title);
      if (f.publishedOn) headers['x-published-on'] = f.publishedOn;
      const r = await api('POST', `/api/v1/admin/sources/${id}/documents`, undefined, { raw: file, contentType: file.type || 'application/octet-stream', headers });
      flash(r.data.duplicate ? 'Identical document already preserved — no new copy stored.' : 'Document preserved.');
      route();
    });
  } },
  h('label', {}, 'File', fileInput),
  field('Source URL', 'sourceUri', { type: 'url' }),
  field('Title', 'title'),
  field('Published on', 'publishedOn', { type: 'date' }),
  h('button', { type: 'submit' }, 'Upload and preserve'));

  show(
    h('p', {}, h('a', { href: '#/sources' }, '← Sources')),
    h('h1', {}, source.name, ' ', source.isSynthetic ? badge('synthetic') : ''),
    h('section', {},
      h('p', {}, 'Authority: ', source.authority, ' · Kind: ', source.kind),
      h('p', {}, 'Licence: ', source.licence ?? 'not recorded', ' · Terms: ', source.termsUrl ? h('a', { href: source.termsUrl, rel: 'noopener noreferrer', target: '_blank' }, source.termsUrl) : '—',
        ' (reviewed ', fmtDate(source.termsReviewedOn), ')'),
      source.attribution ? h('p', {}, 'Attribution: ', source.attribution) : null),
    h('h2', {}, 'Preserved documents'),
    h('section', {}, table([
      { label: 'File', render: (d) => h('a', { href: `/api/v1/source-documents/${d.id}/content`, target: '_blank', rel: 'noopener' }, d.filename ?? d.sha256.slice(0, 12)) },
      { label: 'Type', render: (d) => d.mediaType },
      { label: 'Bytes', num: true, render: (d) => d.byteSize.toLocaleString('en-AU') },
      { label: 'SHA-256', render: (d) => h('code', { title: d.sha256 }, d.sha256.slice(0, 16), '…') },
      { label: 'Retrieved', render: (d) => fmtTime(d.retrievedAt) },
      { label: 'Published', render: (d) => fmtDate(d.publishedOn) },
      { label: 'Source URL', render: (d) => d.sourceUri ?? '—' },
      { label: 'Extract', render: (d) => extractControl(d, parsers) },
    ], docs)),
    h('section', {}, h('h2', {}, 'Upload a document'), h('p', { class: 'muted' }, 'Originals are stored by content hash and can never be replaced.'), form),
  );
}

// ------------------------------------------------------------ instruments

async function instrumentsView() {
  const [{ data }, { data: sources }] = await Promise.all([api('GET', '/api/v1/admin/instruments'), api('GET', '/api/v1/admin/sources')]);
  const form = h('form', { class: 'grid', onsubmit: (e) => {
    e.preventDefault();
    guarded(async () => {
      const r = await api('POST', '/api/v1/admin/instruments', formData(form));
      location.hash = `#/instruments/${r.data.id}`;
    });
  } },
  select('Type', 'instrumentType', [['modern_award', 'Modern award'], ['enterprise_agreement', 'Enterprise agreement'], ['legislation', 'Legislation'], ['regulation', 'Regulation'], ['determination', 'Determination'], ['guidance', 'Guidance'], ['other_instrument', 'Other instrument']]),
  field('Code', 'code', { required: true, placeholder: 'MA000004' }),
  field('Title', 'title', { required: true }),
  field('Authority', 'authority', { required: true }),
  select('Source', 'sourceId', sources.map((s) => [s.id, s.name])),
  h('button', { type: 'submit', disabled: sources.length === 0 }, 'Create instrument'));

  show(
    h('h1', {}, 'Instruments'),
    h('section', {}, table([
      { label: 'Code', render: (i) => h('a', { href: `#/instruments/${i.id}` }, i.code) },
      { label: 'Title', render: (i) => i.title },
      { label: 'Type', render: (i) => i.instrumentType.replace('_', ' ') },
      { label: 'In effect today', render: (i) => i.currentVersion ? `${i.currentVersion.versionLabel} (from ${i.currentVersion.effectiveFrom})` : '—' },
      { label: '', render: (i) => (i.isSynthetic ? badge('synthetic') : '') },
    ], data)),
    h('section', {}, h('h2', {}, 'New instrument'), sources.length ? form : h('p', { class: 'muted' }, 'Register a source first.')),
  );
}

async function instrumentView(id) {
  const [{ data: instruments }, { data: versions }, { data: policyRows }, { data: feeds }, { data: ruleSets }] = await Promise.all([
    api('GET', '/api/v1/admin/instruments'), api('GET', `/api/v1/admin/instruments/${id}/versions`),
    api('GET', `/api/v1/admin/publication-policies?instrumentId=${id}`), api('GET', `${IA}/feeds`),
    api('GET', `/api/v1/admin/instruments/${id}/rule-sets`),
  ]);
  const inst = instruments.find((i) => i.id === id);
  if (!inst) throw new Error('Instrument not found');
  const { data: docs } = await api('GET', `/api/v1/admin/sources/${inst.sourceId}/documents`);
  const policySection = publicationPolicySection(id, policyRows, feeds);

  const form = h('form', { class: 'grid', onsubmit: (e) => {
    e.preventDefault();
    guarded(async () => {
      const r = await api('POST', `/api/v1/admin/instruments/${id}/versions`, formData(form));
      location.hash = `#/versions/${r.data.id}`;
    });
  } },
  field('Version label', 'versionLabel', { required: true, placeholder: 'Consolidated to PR…' }),
  field('Title', 'title', { required: true, value: inst.title }),
  field('Effective from', 'effectiveFrom', { type: 'date', required: true }),
  field('Effective to (exclusive)', 'effectiveTo', { type: 'date' }),
  select('Commencement', 'commencementBasis', [['on_date', 'On the date'], ['first_full_pay_period_on_or_after', 'First full pay period on or after']]),
  field('Published by authority on', 'publishedOn', { type: 'date' }),
  select('Source document', 'sourceDocumentId', docs.map((d) => [d.id, `${d.filename ?? d.sha256.slice(0, 12)} (${d.retrievedAt.slice(0, 10)})`])),
  h('button', { type: 'submit', disabled: docs.length === 0 }, 'Create draft version'));

  const publicVersions = versions.filter((v) => v.publishedAt);
  const fromSel = h('select', {}, publicVersions.map((v) => h('option', { value: v.id }, v.versionLabel)));
  const toSel = h('select', {}, versions.map((v) => h('option', { value: v.id }, `${v.versionLabel} (${v.status})`)));
  const diffOut = h('div');
  const compare = h('div', { class: 'actions' }, h('label', {}, 'From', fromSel), h('label', {}, 'To', toSel),
    h('button', { type: 'button', class: 'secondary', onclick: () => guarded(async () => {
      const r = await api('GET', `/api/v1/instruments/${id}/compare?from=${fromSel.value}&to=${toSel.value}`).catch(async (err) => {
        if (err.status === 404) throw new Error('Comparison of unpublished drafts is available to staff from the version page.');
        throw err;
      });
      diffOut.replaceChildren(renderDiff(r.data.diff));
    }) }, 'Compare'));

  show(
    h('p', {}, h('a', { href: '#/instruments' }, '← Instruments')),
    h('h1', {}, inst.code, ' — ', inst.title, ' ', inst.isSynthetic ? badge('synthetic') : ''),
    h('section', {}, table([
      { label: 'Version', render: (v) => h('a', { href: `#/versions/${v.id}` }, v.versionLabel) },
      { label: 'Status', render: (v) => [badge(v.status), v.reviewStatus === 'unreviewed' ? [' ', badge('unreviewed')] : null] },
      { label: 'Effective', render: (v) => `${v.effectiveFrom} → ${v.effectiveTo ?? 'open'}` },
      { label: 'Commencement', render: (v) => (v.commencementBasis === 'on_date' ? 'on date' : v.commencementBasis ? 'first full pay period on/after' : 'not stated') },
      { label: 'Published', render: (v) => fmtTime(v.publishedAt) },
    ], versions)),
    h('section', {}, h('h2', {}, 'Rule sets'),
      ruleSets.length ? table([
        { label: 'Rule set', render: (r) => h('a', { href: `#/rule-sets/${r.id}` }, r.versionLabel) },
        { label: 'Status', render: (r) => [badge(r.status), r.reviewStatus === 'unreviewed' ? [' ', badge('unreviewed')] : null] },
        { label: 'Made by', render: (r) => (r.generation ? `generated (${r.generation.generator})` : 'people') },
        { label: 'Effective', render: (r) => `${r.effectiveFrom} → ${r.effectiveTo ?? 'open'}` },
      ], ruleSets) : h('p', { class: 'muted' }, 'No rule sets. Base rules are generated automatically when a version is published.')),
    publicVersions.length && versions.length > 1 ? h('section', {}, h('h2', {}, 'Compare versions'), compare, diffOut) : null,
    h('section', {}, h('h2', {}, 'New draft version'), docs.length ? form : h('p', { class: 'muted' }, 'Upload a source document for this instrument\'s source first.')),
    policySection,
  );
}

// ------------------------------------------------------------ rule set (ADR-0017, generated: ADR-0023)

async function ruleSetView(id) {
  const { data: r } = await api('GET', `/api/v1/admin/rule-sets/${id}`);
  const g = r.generation;
  const unreviewed = r.reviewStatus === 'unreviewed' && ['published', 'superseded'].includes(r.status);
  const note = h('textarea', { rows: 2, maxlength: 2000, placeholder: 'What you checked against the award (optional)' });
  const reviewBox = unreviewed ? h('form', { class: 'review', onsubmit: (e) => { e.preventDefault(); guarded(async () => {
    if (!confirm('Mark these rules as reviewed? Your name is recorded as the reviewer.')) return;
    await api('POST', `/api/v1/admin/rule-sets/${id}/review`, { note: note.value.trim() || null });
    flash('Marked as reviewed.');
    route();
  }); } },
    h('p', {}, badge('unreviewed'), ' Generated from the award data and ', h('strong', {}, 'not yet checked by a person'),
      '. Calculations already use them and show this flag. Check the rules and the gaps below against the award text, then mark them reviewed, or write a rule set of your own (it replaces these).'),
    h('label', {}, 'Note ', note), h('button', { type: 'submit' }, 'Mark reviewed')) : null;
  const d = r.definition;
  const rules = [
    ...(d.penalties ?? []).map((p) => ({ kind: 'penalty', id: p.id, what: `${p.days.join(', ')} ${p.from}–${p.to}`, who: p.employmentTypes.join(', '), ref: p.componentKey ?? `${p.componentFamily}:* (per classification)`, clause: p.clauseKey })),
    ...(d.allowances ?? []).map((a) => ({ kind: 'allowance', id: a.id, what: `claim ${a.claim}`, who: 'all', ref: a.componentKey, clause: a.clauseKey })),
    ...(d.notModelled ?? []).map((n) => ({ kind: 'refused', id: n.id, what: `${n.days.join(', ')}: ${n.reason}`, who: n.employmentTypes.join(', '), ref: `${n.componentFamily}:*`, clause: n.clauseKey })),
    ...(d.overtime ?? []).map((o) => ({ kind: 'overtime', id: o.id, what: `after ${o.afterDailyHours} h`, who: o.employmentTypes.join(', '), ref: o.tiers.map((t) => t.componentKey).join(', '), clause: o.clauseKey })),
  ];
  show(
    h('p', {}, h('a', { href: `#/instruments/${r.instrumentId}` }, '← Instrument')),
    h('h1', {}, r.versionLabel, ' ', badge(r.status), unreviewed ? [' ', badge('unreviewed')] : null),
    h('section', {},
      h('p', {}, 'Effective ', r.effectiveFrom, ' → ', r.effectiveTo ?? 'open-ended', ' · ordinary rate ', d.ordinaryRate.basis.replace('_', ' '),
        ' · lines rounded ', d.lineRounding.mode.replace('_', ' '), ' to ', String(d.lineRounding.places), ' places'),
      g ? h('p', { class: 'muted' }, 'Generated by ', g.generator, ' from version ', h('a', { href: `#/versions/${g.versionId}` }, g.versionLabel), ' on ', fmtTime(g.generatedAt), '.') : null,
      r.reviewedAt ? h('p', { class: 'muted' }, 'Reviewed ', fmtTime(r.reviewedAt), ' by ', who(r.reviewedBy), r.reviewNote ? ` — ${r.reviewNote}` : '') : null,
      r.changeSummary ? h('p', {}, r.changeSummary) : null,
      reviewBox),
    h('section', {}, h('h2', {}, `Rules (${rules.length})`), table([
      { label: 'Kind', render: (x) => badge(x.kind) },
      { label: 'Rule', render: (x) => h('code', {}, x.id) },
      { label: 'When / what', render: (x) => x.what },
      { label: 'Employment', render: (x) => x.who },
      { label: 'Component', render: (x) => h('code', {}, x.ref) },
      { label: 'Clause', render: (x) => x.clause },
    ], rules)),
    g ? h('section', {}, h('h2', {}, `What the data could not express (${g.gaps.length})`),
      h('p', { class: 'muted' }, 'None of these became a rule. Where a gap is ordinary time on known days, calculations on those days are refused (kind "refused" above) instead of being paid at the ordinary rate.'),
      h('ul', { class: 'issues warnings' }, g.assumptions.map((a) => h('li', {}, 'Assumption: ', a))),
      table([
        { label: 'Subject', render: (x) => x.subject.replaceAll('_', ' ') },
        { label: 'Item', render: (x) => x.name ?? x.componentFamily ?? x.componentKey ?? (x.classificationKeys ? `${x.classificationKeys.length} classifications` : '') },
        { label: 'Why', render: (x) => [x.reason, x.refused ? ' (refused)' : ''] },
      ], g.gaps)) : null,
  );
}

/** Co-signed publication policies of one instrument (ADR-0012). */
function publicationPolicySection(instrumentId, rows, feeds) {
  const P = '/api/v1/admin/publication-policies';
  const act = (path, body, message) => guarded(async () => {
    await api('POST', path, body);
    flash(message);
    route();
  });
  const today = new Date().toISOString().slice(0, 10);
  const inYear = new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);
  const form = h('form', { class: 'grid', onsubmit: (e) => {
    e.preventDefault();
    const body = formData(form);
    act(P, { ...body, instrumentId }, 'Policy created. It needs approval by a different publisher before it has any effect.');
  } },
  select('Feed', 'feedId', feeds.map((f) => [f.id, `${f.name}${f.parser ? '' : ' (no parser set)'}`])),
  field('Largest increase (%)', 'maxIncreasePercent', { required: true, value: '5', pattern: '\\d{1,3}(\\.\\d{1,2})?' }),
  field('Valid from', 'validFrom', { type: 'date', required: true, value: today }),
  field('Expires on (≤ 366 days)', 'expiresOn', { type: 'date', required: true, value: inYear }),
  field('Rationale', 'rationale', { required: true, placeholder: 'e.g. annual wage review' }),
  h('button', { type: 'submit', disabled: feeds.length === 0 }, 'Create policy'));

  return h('section', {},
    h('h2', {}, 'Automatic publication (co-signed policies)'),
    h('p', { class: 'muted' },
      'While a policy is active, a version retrieved by its feed is published without a second reviewer only if the only differences from the published version are rate increases within the band, with no validation issues at all. ',
      'One publisher creates a policy, a different publisher approves it, and it lasts at most a year. Anything else, including the first version, is published by people. Any staff member can revoke a policy.'),
    table([
      { label: 'Feed', render: (p) => h('a', { href: `#/ingest/feeds/${p.feedId}` }, p.feedName) },
      { label: 'Band', render: (p) => `≤ ${p.maxIncreasePercent}%` },
      { label: 'Valid', render: (p) => `${p.validFrom} → ${p.expiresOn}` },
      { label: 'Status', render: (p) => badge(p.effectiveStatus) },
      { label: 'Created', render: (p) => `${who(p.createdBy)}, ${fmtTime(p.createdAt)}` },
      { label: 'Approved', render: (p) => (p.approvedBy ? `${who(p.approvedBy)}, ${fmtTime(p.approvedAt)}` : '—') },
      { label: 'Rationale', render: (p) => (p.revocationReason ? `${p.rationale} — revoked: ${p.revocationReason}` : p.rationale) },
      { label: '', render: (p) => h('span', { class: 'actions' },
        p.status === 'pending_approval' && p.createdBy !== me?.id
          ? h('button', { type: 'button', onclick: () => {
            if (confirm(`Approve automatic publication of rate increases up to ${p.maxIncreasePercent}% from "${p.feedName}" until ${p.expiresOn}?`)) {
              act(`${P}/${p.id}/approve`, {}, 'Policy approved and active.');
            }
          } }, 'Approve')
          : null,
        p.status !== 'revoked'
          ? h('button', { type: 'button', class: 'danger', onclick: () => {
            const reason = prompt('Reason for revoking (recorded permanently):');
            if (reason) act(`${P}/${p.id}/revoke`, { reason }, 'Policy revoked.');
          } }, 'Revoke')
          : null) },
    ], rows),
    h('h2', {}, 'New policy'),
    feeds.length ? form : h('p', { class: 'muted' }, 'Create a feed (Ingestion) first.'));
}

function renderDiff(diff) {
  const parts = [h('p', {}, Object.entries(diff.summary).map(([s, c]) => `${s}: +${c.added} −${c.removed} ~${c.changed}`).join(' · '))];
  for (const section of ['payComponents', 'classifications', 'clauses', 'definitions']) {
    const d = diff[section];
    if (!d.added.length && !d.removed.length && !d.changed.length) continue;
    parts.push(h('h2', {}, section));
    const items = [];
    for (const a of d.added) items.push(h('li', {}, h('span', { class: 'diff-to' }, `+ ${a.key}`)));
    for (const r of d.removed) items.push(h('li', {}, h('span', { class: 'diff-from' }, `− ${r.key}`)));
    for (const c of d.changed) {
      items.push(h('li', {}, h('strong', {}, c.key), h('ul', {}, Object.entries(c.changes).filter(([f]) => f !== 'content_hash').map(([f, v]) =>
        h('li', {}, `${f}: `, h('span', { class: 'diff-from' }, JSON.stringify(v.from)), ' → ', h('span', { class: 'diff-to' }, JSON.stringify(v.to)))))));
    }
    parts.push(h('ul', {}, items));
  }
  return h('div', {}, parts);
}

// ------------------------------------------------------------ version

async function versionView(id) {
  const { data: v } = await api('GET', `/api/v1/admin/versions/${id}`);
  const doc = await api('GET', `/api/v1/source-documents/${v.sourceDocumentId}`).then((r) => r.data).catch(() => null);
  const act = (label, path, opts = {}) => h('button', { type: 'button', class: opts.cls, onclick: () => guarded(async () => {
    let body;
    if (opts.reason) {
      const reason = prompt('Reason for withdrawal (recorded permanently):');
      if (!reason) return;
      body = { reason };
    }
    if (opts.confirm && !confirm(opts.confirm)) return;
    const r = await api('POST', `/api/v1/admin/versions/${id}/${path}`, body ?? {});
    flash(`${label}: done.${r.data.notes?.length ? ' ' + r.data.notes.join(' ') : ''}`);
    route();
  }) }, label);

  const actions = h('div', { class: 'actions' },
    v.status === 'draft' ? act('Submit for review', 'submit') : null,
    v.status === 'in_review' ? act('Return to draft', 'return', { cls: 'secondary' }) : null,
    v.status === 'in_review' ? act('Publish', 'publish', { confirm: 'Publish this version? Published law becomes immutable and visible to all users.' }) : null,
    ['draft', 'in_review', 'published', 'superseded'].includes(v.status) ? act('Withdraw', 'withdraw', { cls: 'danger', reason: true }) : null);

  // Unreviewed versions (ADR-0022): published automatically; a publisher checks them afterwards.
  const unreviewed = v.reviewStatus === 'unreviewed' && ['published', 'superseded'].includes(v.status);
  const reviewBox = unreviewed ? (() => {
    const basis = h('select', { name: 'commencementBasis' },
      h('option', { value: '' }, v.commencementBasis ? '(as stated by the source)' : '— choose from the award text —'),
      h('option', { value: 'on_date' }, 'On the date'),
      h('option', { value: 'first_full_pay_period_on_or_after' }, 'First full pay period on or after'));
    if (v.commencementBasis) { basis.value = ''; basis.disabled = true; }
    const note = h('textarea', { name: 'note', rows: 2, maxlength: 2000, placeholder: 'What you checked (optional)' });
    return h('form', { class: 'review', onsubmit: (e) => { e.preventDefault(); guarded(async () => {
      const body = { note: note.value.trim() || null };
      if (basis.value) body.commencementBasis = basis.value;
      if (!confirm('Mark this version as reviewed? Your name is recorded as its reviewer.')) return;
      await api('POST', `/api/v1/admin/versions/${id}/review`, body);
      flash('Marked as reviewed.');
      route();
    }); } },
      h('p', {}, badge('unreviewed'), ' Published automatically and ', h('strong', {}, 'not yet checked by a person'),
        '. It is already in use; every result based on it is flagged unreviewed until it is reviewed. Compare it with the source, then mark it reviewed, or withdraw it.'),
      v.provenance?.extraction?.issues?.length ? h('p', { class: 'muted' }, 'Extraction issues at publication: ',
        v.provenance.extraction.issues.map((i) => `${i.code} (${i.severity})`).join(', ')) : null,
      h('label', {}, 'Commencement basis ', basis),
      h('label', {}, 'Note ', note),
      h('button', { type: 'submit' }, 'Mark reviewed'));
  })() : null;

  const validation = h('div', {},
    v.validation.errors.length ? h('div', {}, h('strong', {}, 'Errors (block publication)'), h('ul', { class: 'issues errors' }, v.validation.errors.map((e) => h('li', {}, e)))) : h('p', { class: 'muted' }, 'No validation errors.'),
    v.validation.warnings.length ? h('div', {}, h('strong', {}, 'Warnings'), h('ul', { class: 'issues warnings' }, v.validation.warnings.map((w) => h('li', {}, w)))) : null);

  // Side-by-side: original source (left) and extracted structured content (right).
  const viewer = doc && ['application/pdf', 'text/plain', 'application/json', 'text/csv'].includes(doc.mediaType)
    ? h('iframe', { src: `/api/v1/source-documents/${doc.id}/content`, title: 'Original source document' })
    : h('p', { class: 'muted' }, doc ? h('a', { href: `/api/v1/source-documents/${doc.id}/content?download=1` }, `Download original (${doc.mediaType})`) : 'Source document unavailable.');

  const c = v.content;
  const panes = {
    Clauses: () => h('div', { class: 'scroll' }, c.clauses.map((cl) => h('div', { class: 'clause' },
      h('span', { class: 'key' }, cl.key), cl.heading ?? '', cl.textStatus === 'not_captured' ? h('span', { class: 'badge' }, 'text not captured') : null,
      cl.body ? h('pre', {}, cl.body) : null, cl.sourceLocation ? h('div', { class: 'muted' }, 'Source location: ', cl.sourceLocation) : null))),
    Classifications: () => table([
      { label: 'Key', render: (x) => h('code', {}, x.key) }, { label: 'Title', render: (x) => x.title },
      { label: 'Level', num: true, render: (x) => x.levelOrdinal ?? '—' }, { label: 'Stream', render: (x) => x.stream ?? '—' },
      { label: 'Clause', render: (x) => x.clauseKey }], c.classifications),
    'Pay components': () => table([
      { label: 'Key', render: (x) => h('code', {}, x.key) }, { label: 'Kind', render: (x) => x.kind }, { label: 'Name', render: (x) => x.name },
      { label: 'Classification', render: (x) => x.classificationKey ?? '—' }, { label: 'Applies to', render: (x) => x.employmentTypes?.join(', ') ?? 'all' },
      { label: 'Rate', num: true, render: (x) => (x.amount === null ? `${x.percentage}%` : x.rateBasis === 'as_stated' ? `$${x.amount} (as stated)` : `$${x.amount} ${x.rateBasis.replace('per_', '/')}`) },
      { label: 'Dates', render: (x) => (x.effectiveFrom || x.effectiveTo ? `${x.effectiveFrom ?? '…'} → ${x.effectiveTo ?? '…'}` : 'version period') },
      { label: 'Clause', render: (x) => x.clauseKey }], c.payComponents),
    Definitions: () => table([{ label: 'Term', render: (x) => x.term }, { label: 'Definition', render: (x) => x.definition }, { label: 'Clause', render: (x) => x.clauseKey }], c.definitions),
  };
  const paneBox = h('div');
  const tabButtons = Object.keys(panes).map((name) => h('button', { type: 'button', role: 'tab', onclick: (e) => {
    for (const b of tabButtons) b.setAttribute('aria-selected', String(b === e.currentTarget));
    paneBox.replaceChildren(panes[name]());
  } }, `${name} (${{ Clauses: c.clauses, Classifications: c.classifications, 'Pay components': c.payComponents, Definitions: c.definitions }[name].length})`));
  tabButtons[0].setAttribute('aria-selected', 'true');
  paneBox.replaceChildren(panes.Clauses());

  const importBox = v.status === 'draft' ? h('section', {},
    h('h2', {}, 'Replace draft content (JSON)'),
    h('p', { class: 'muted' }, 'Shape: { clauses, definitions, crossReferences, classifications, payComponents }. Amounts are decimal strings. Every classification and pay component must cite a clause key.'),
    (() => {
      const ta = h('textarea', { spellcheck: 'false' });
      ta.value = JSON.stringify({
        clauses: c.clauses.map(({ key, parentKey, heading, body, textStatus, sourceLocation }) => ({ key, parentKey, heading, body, textStatus, sourceLocation })),
        definitions: c.definitions, crossReferences: c.crossReferences,
        classifications: c.classifications,
        payComponents: c.payComponents,
      }, null, 2);
      return h('div', {}, ta, h('div', { class: 'actions' }, h('button', { type: 'button', onclick: () => guarded(async () => {
        let parsed;
        try { parsed = JSON.parse(ta.value); } catch { throw new Error('The JSON is not valid.'); }
        await api('PUT', `/api/v1/admin/versions/${id}/content`, parsed);
        flash('Draft content replaced.');
        route();
      }) }, 'Replace content')));
    })()) : null;

  show(
    h('p', {}, h('a', { href: `#/instruments/${v.instrumentId}` }, '← Instrument')),
    h('h1', {}, v.versionLabel, ' ', badge(v.status), unreviewed ? [' ', badge('unreviewed')] : null),
    h('section', {},
      h('p', {}, v.title),
      h('p', {}, 'Effective ', v.effectiveFrom, ' → ', v.effectiveTo ?? 'open-ended', ' · ',
        v.commencementBasis === 'on_date' ? 'commences on the date'
          : v.commencementBasis ? 'commences from the first full pay period on or after the date' : 'commencement basis not stated by the source'),
      v.reviewedAt ? h('p', { class: 'muted' }, 'Reviewed ', fmtTime(v.reviewedAt), ' by ', who(v.reviewedBy), v.reviewNote ? ` — ${v.reviewNote}` : '') : null,
      h('p', { class: 'muted' }, 'Created ', fmtTime(v.createdAt), ' · Submitted ', fmtTime(v.submittedAt), ' · Published ', fmtTime(v.publishedAt),
        v.withdrawnAt ? ` · Withdrawn ${fmtTime(v.withdrawnAt)}: ${v.withdrawnReason}` : ''),
      v.changeSummary ? h('p', {}, 'Change summary: ', v.changeSummary) : null,
      v.autoPublishedPolicyId ? h('p', {}, badge('auto_published'), ' Published automatically: a rate-only increase within the band of a ',
        h('a', { href: `#/instruments/${v.instrumentId}` }, 'co-signed publication policy'),
        ` (created by ${who(v.provenance?.autoPublication?.createdBy)}, approved by ${who(v.provenance?.autoPublication?.approvedBy)}). No individual publisher.`) : null,
      v.provenance?.extraction ? h('p', {}, v.publishedFromExtractionId ? 'Published from ' : 'Proposed from ', h('a', { href: `#/ingest/extractions/${v.provenance.extraction.id}` }, 'extraction'),
        ` (parser ${v.provenance.extraction.parser} ${v.provenance.extraction.parserVersion}, ${String(v.provenance.extraction.changeClass ?? '').replaceAll('_', ' ')} change).`) : null,
      reviewBox, actions, validation),
    h('div', { class: 'split' },
      h('section', {}, h('h2', {}, 'Original source'), doc ? h('p', { class: 'muted' }, doc.filename ?? '', ' · sha256 ', h('code', {}, doc.sha256.slice(0, 16), '…')) : null, viewer),
      h('section', {}, h('h2', {}, 'Extracted content'), h('div', { class: 'tabs', role: 'tablist' }, tabButtons), paneBox)),
    importBox,
  );
}

// ------------------------------------------------------------ ingestion

const IA = '/api/v1/admin/ingest';
const OUTCOME_LABEL = { new_document: 'new document', unchanged: 'unchanged', not_modified: 'not modified', failed: 'failed' };
const docLink = (id, label) => (id ? h('a', { href: `/api/v1/source-documents/${id}/content`, target: '_blank', rel: 'noopener' }, label ?? id.slice(0, 8)) : '—');

function changeSummaryText(s) {
  if (!s) return '—';
  const fmt = (n) => n.toLocaleString('en-AU');
  const size = s.oldBytes !== undefined ? `${fmt(s.oldBytes)} → ${fmt(s.newBytes)} bytes` : `${fmt(s.newBytes)} bytes`;
  const lines = s.addedLines !== undefined ? ` · +${s.addedLines} −${s.removedLines} lines` : '';
  return `${size}${lines} (${s.comparison.replaceAll('_', ' ')})`;
}

async function ingestView() {
  const [{ data: feeds }, { data: changes }, { data: sources }, { data: connectors }, { data: extractions }, { data: parsers }] = await Promise.all([
    api('GET', `${IA}/feeds`), api('GET', `${IA}/changes?status=open&limit=100`),
    api('GET', '/api/v1/admin/sources'), api('GET', `${IA}/connectors`),
    api('GET', `${IA}/extractions?status=pending,quarantined,ready&limit=100`), api('GET', `${IA}/parsers`),
  ]);
  const sourceName = Object.fromEntries(sources.map((x) => [x.id, x.name]));
  const form = h('form', { class: 'grid', onsubmit: (e) => {
    e.preventDefault();
    guarded(async () => {
      const body = formData(form);
      if (body.checkIntervalMinutes) body.checkIntervalMinutes = Number(body.checkIntervalMinutes);
      const r = await api('POST', `${IA}/feeds`, body);
      location.hash = `#/ingest/feeds/${r.data.id}`;
    });
  } },
  field('Key', 'key', { required: true, placeholder: 'ma000004-award-document', pattern: '[a-z0-9][a-z0-9_\\-]{1,62}' }),
  field('Name', 'name', { required: true }),
  select('Source', 'sourceId', sources.map((x) => [x.id, `${x.name}${x.termsReviewedOn ? '' : ' (terms not reviewed)'}`])),
  select('Connector', 'connector', connectors.map((c) => [c.key, `${c.label}${c.configured ? '' : ' (no key configured)'}`])),
  field('Target URL', 'targetUrl', { type: 'url', required: true }),
  field('Check every (minutes)', 'checkIntervalMinutes', { type: 'number', min: 15, value: 1440 }),
  select('Extract changes with', 'parser', [['', 'No parser'], ...parsers.map((p) => [p.name, `${p.name} ${p.version}`])]),
  h('label', {}, 'Enabled', h('input', { type: 'checkbox', name: 'enabled' })),
  h('button', { type: 'submit', disabled: sources.length === 0 }, 'Create feed'));

  show(
    h('h1', {}, 'Source ingestion'),
    h('section', {}, h('h2', {}, `Changes awaiting review (${changes.length})`), table([
      { label: 'Detected', render: (c) => h('a', { href: `#/ingest/changes/${c.id}` }, fmtTime(c.detectedAt)) },
      { label: 'Feed', render: (c) => c.feedName },
      { label: 'Kind', render: (c) => badge(c.significance) },
      { label: 'Summary', render: (c) => changeSummaryText(c.summary) },
    ], changes)),
    h('section', {}, h('h2', {}, `Extractions awaiting a decision (${extractions.length})`),
      h('p', { class: 'muted' }, 'Pending, quarantined and ready extractions. Request one from a preserved document on its source page, or name a parser on a feed.'),
      extractionTable(extractions)),
    h('section', {}, h('h2', {}, 'Feeds'), table([
      { label: 'Name', render: (x) => h('a', { href: `#/ingest/feeds/${x.id}` }, x.name) },
      { label: 'Source', render: (x) => sourceName[x.sourceId] ?? x.sourceId },
      { label: 'Connector', render: (x) => x.connector },
      { label: 'Parser', render: (x) => x.parser ?? '—' },
      { label: 'Enabled', render: (x) => (x.enabled ? 'yes' : 'no') },
      { label: 'Last checked', render: (x) => fmtTime(x.lastCheckedAt) },
      { label: 'Last outcome', render: (x) => (x.lastOutcome ? badge(x.lastOutcome) : '—') },
      { label: 'Failures', num: true, render: (x) => x.consecutiveFailures },
      { label: 'Open changes', num: true, render: (x) => x.openChanges },
    ], feeds)),
    h('section', {}, h('h2', {}, 'New feed'),
      h('p', { class: 'muted' }, 'Allowed hosts: ', connectors.map((c) => `${c.key}: ${c.allowedHosts.join(', ') || 'none configured'}`).join(' · '),
        '. A feed can be enabled only after the source’s terms of use have been reviewed.'),
      sources.length ? form : h('p', { class: 'muted' }, 'Register a source first.')),
  );
}

async function feedView(id) {
  const [{ data: feed }, { data: runs }, { data: changes }, { data: parsers }] = await Promise.all([
    api('GET', `${IA}/feeds/${id}`), api('GET', `${IA}/feeds/${id}/runs?limit=50`), api('GET', `${IA}/changes?feedId=${id}&limit=50`),
    api('GET', `${IA}/parsers`),
  ]);
  const parserSelect = h('select', { name: 'parser' }, h('option', { value: '' }, 'No parser'),
    parsers.map((p) => h('option', { value: p.name }, `${p.name} ${p.version}`)));
  parserSelect.value = feed.parser ?? '';
  const patch = (body, message) => guarded(async () => {
    await api('PATCH', `${IA}/feeds/${id}`, body);
    flash(message);
    route();
  });
  const form = h('form', { class: 'grid', onsubmit: (e) => {
    e.preventDefault();
    const body = formData(form);
    if (body.checkIntervalMinutes) body.checkIntervalMinutes = Number(body.checkIntervalMinutes);
    body.parser = parserSelect.value || null;
    patch(body, 'Feed updated.');
  } },
  field('Name', 'name', { value: feed.name, required: true }),
  field('Target URL', 'targetUrl', { type: 'url', value: feed.targetUrl, required: true }),
  field('Check every (minutes)', 'checkIntervalMinutes', { type: 'number', min: 15, value: feed.checkIntervalMinutes }),
  h('label', {}, 'Extract changes with', parserSelect),
  h('button', { type: 'submit', class: 'secondary' }, 'Save'));

  show(
    h('p', {}, h('a', { href: '#/ingest' }, '← Ingestion')),
    h('h1', {}, feed.name, ' ', badge(feed.enabled ? 'enabled' : 'disabled')),
    h('section', {},
      h('p', {}, 'Connector: ', h('code', {}, feed.connector), ' · Target: ', h('code', {}, feed.targetUrl),
        ' · Changes extracted with: ', feed.parser ? h('code', {}, feed.parser) : 'no parser'),
      h('p', {}, 'Checks every ', feed.checkIntervalMinutes, ' minutes · Next check ', fmtTime(feed.nextCheckAt),
        ' · Last checked ', fmtTime(feed.lastCheckedAt), ' · Consecutive failures ', feed.consecutiveFailures),
      h('p', {}, 'Latest preserved document: ', docLink(feed.lastDocumentId)),
      h('div', { class: 'actions' },
        h('button', { type: 'button', onclick: () => guarded(async () => {
          const r = await api('POST', `${IA}/feeds/${id}/check`, {});
          flash(r.data.alreadyQueued ? 'A check is already queued for this feed.' : 'Check queued. The worker will run it shortly; refresh to see the run.');
        }) }, 'Check now'),
        feed.enabled
          ? h('button', { type: 'button', class: 'secondary', onclick: () => patch({ enabled: false }, 'Feed disabled.') }, 'Disable')
          : h('button', { type: 'button', class: 'secondary', onclick: () => patch({ enabled: true }, 'Feed enabled; first check scheduled now.') }, 'Enable'))),
    h('section', {}, h('h2', {}, 'Runs'), table([
      { label: 'Started', render: (r) => h('a', { href: `#/ingest/runs/${r.id}` }, fmtTime(r.startedAt)) },
      { label: 'Trigger', render: (r) => r.trigger },
      { label: 'Status', render: (r) => badge(r.status) },
      { label: 'Outcome', render: (r) => (r.outcome ? OUTCOME_LABEL[r.outcome] : '—') },
      { label: 'Attempts', num: true, render: (r) => r.attempts },
      { label: 'Error', render: (r) => r.error ?? '' },
    ], runs)),
    h('section', {}, h('h2', {}, 'Detected changes'), table([
      { label: 'Detected', render: (c) => h('a', { href: `#/ingest/changes/${c.id}` }, fmtTime(c.detectedAt)) },
      { label: 'Kind', render: (c) => badge(c.significance) },
      { label: 'Status', render: (c) => badge(c.status) },
      { label: 'Summary', render: (c) => changeSummaryText(c.summary) },
    ], changes)),
    h('section', {}, h('h2', {}, 'Settings'), form),
  );
}

async function runView(id) {
  const { data: run } = await api('GET', `${IA}/runs/${id}`);
  show(
    h('p', {}, h('a', { href: `#/ingest/feeds/${run.feedId}` }, '← Feed')),
    h('h1', {}, 'Run ', badge(run.status)),
    h('section', {},
      h('p', {}, 'Trigger: ', run.trigger, ' · Started ', fmtTime(run.startedAt), ' · Finished ', fmtTime(run.finishedAt), ' · Attempts ', run.attempts),
      h('p', {}, 'Outcome: ', run.outcome ? OUTCOME_LABEL[run.outcome] : '—', ' · Document: ', docLink(run.documentId)),
      run.error ? h('ul', { class: 'issues errors' }, h('li', {}, run.error)) : null),
    h('section', {}, h('h2', {}, 'Requests made'), table([
      { label: 'Attempt', num: true, render: (r) => r.attempt },
      { label: 'When', render: (r) => fmtTime(r.startedAt) },
      { label: 'URL', render: (r) => h('code', {}, r.finalUrl ?? r.requestedUrl) },
      { label: 'Conditional', render: (r) => Object.entries(r.requestHeaders).map(([k, v]) => `${k}: ${v}`).join('; ') || '—' },
      { label: 'HTTP', num: true, render: (r) => r.httpStatus ?? '—' },
      { label: 'Outcome', render: (r) => badge(r.outcome) },
      { label: 'Type', render: (r) => r.mediaType ?? '—' },
      { label: 'Bytes', num: true, render: (r) => (r.byteSize === null ? '—' : r.byteSize.toLocaleString('en-AU')) },
      { label: 'ms', num: true, render: (r) => r.durationMs ?? '—' },
      { label: 'Error', render: (r) => r.error ?? '' },
    ], run.retrievals)),
  );
}

async function changeView(id) {
  const { data: c } = await api('GET', `${IA}/changes/${id}`);
  const docs = await Promise.all([c.previousDocumentId, c.newDocumentId].map((d) => (d
    ? api('GET', `/api/v1/source-documents/${d}`).then((r) => r.data).catch(() => null)
    : null)));
  const viewer = (doc, title) => {
    if (!doc) return h('p', { class: 'muted' }, 'None (first retrieval).');
    if (['application/pdf', 'text/plain', 'application/json', 'text/csv'].includes(doc.mediaType)) {
      return h('iframe', { src: `/api/v1/source-documents/${doc.id}/content`, title });
    }
    return h('p', {}, h('a', { href: `/api/v1/source-documents/${doc.id}/content?download=1` }, `Download (${doc.mediaType})`));
  };
  const note = h('input', { name: 'note', placeholder: 'Note (required to dismiss)' });
  const review = (action) => guarded(async () => {
    await api('POST', `${IA}/changes/${id}/${action}`, note.value ? { note: note.value } : {});
    flash(action === 'acknowledge' ? 'Change acknowledged.' : 'Change dismissed.');
    route();
  });
  const s = c.summary;
  show(
    h('p', {}, h('a', { href: `#/ingest/feeds/${c.feedId}` }, '← Feed')),
    h('h1', {}, 'Change in ', c.feedName, ' ', badge(c.significance), ' ', badge(c.status)),
    h('section', {},
      h('p', {}, 'Detected ', fmtTime(c.detectedAt), ' · ', changeSummaryText(s)),
      c.reviewedAt ? h('p', { class: 'muted' }, 'Reviewed ', fmtTime(c.reviewedAt), c.reviewNote ? ` — ${c.reviewNote}` : '') : null,
      s.addedSample?.length ? h('div', {}, h('strong', {}, 'Added lines (sample)'), h('pre', { class: 'diff diff-to' }, s.addedSample.join('\n'))) : null,
      s.removedSample?.length ? h('div', {}, h('strong', {}, 'Removed lines (sample)'), h('pre', { class: 'diff diff-from' }, s.removedSample.join('\n'))) : null,
      h('p', { class: 'muted' }, 'Detection is mechanical: it shows that the source changed, not what the change means. Review the documents before updating the knowledgebase.'),
      c.status === 'open' ? h('div', { class: 'actions' }, note,
        h('button', { type: 'button', onclick: () => review('acknowledge') }, 'Acknowledge'),
        h('button', { type: 'button', class: 'secondary', onclick: () => review('dismiss') }, 'Dismiss')) : null),
    h('div', { class: 'split' },
      h('section', {}, h('h2', {}, 'Previous document'), viewer(docs[0], 'Previous document')),
      h('section', {}, h('h2', {}, 'New document'), viewer(docs[1], 'New document'))),
  );
}

// ------------------------------------------------------------ extraction

const INLINE_TYPES = ['application/pdf', 'text/plain', 'application/json', 'text/csv'];
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function issueCountsText(c) {
  return [c.error ? plural(c.error, 'error') : null, c.quarantine ? `${c.quarantine} to review` : null, c.warning ? plural(c.warning, 'warning') : null]
    .filter(Boolean).join(' · ') || 'none';
}

function extractionTable(rows) {
  return table([
    { label: 'Requested', render: (x) => h('a', { href: `#/ingest/extractions/${x.id}` }, fmtTime(x.requestedAt)) },
    { label: 'Document', render: (x) => x.document.filename ?? x.documentId.slice(0, 8) },
    { label: 'Instrument', render: (x) => (x.instrument ? x.instrument.code : '—') },
    { label: 'Effective from', render: (x) => fmtDate(x.effectiveFrom) },
    { label: 'Status', render: (x) => badge(x.status) },
    { label: 'Change', render: (x) => (x.comparison?.changeClass ? badge(x.comparison.changeClass) : '—') },
    { label: 'Issues', render: (x) => issueCountsText(x.issueCounts) },
    { label: 'Trigger', render: (x) => (x.trigger === 'change' ? 'feed change' : 'staff request') },
  ], rows);
}

/** Select of the parsers that read a media type, plus a button that requests an extraction. */
function extractControl(doc, parsers) {
  const usable = parsers.filter((p) => p.mediaTypes.includes(doc.mediaType));
  if (!usable.length) return h('span', { class: 'muted' }, '—');
  const sel = h('select', { 'aria-label': 'Parser' }, usable.map((p) => h('option', { value: p.name }, `${p.name} ${p.version}`)));
  return h('span', { class: 'actions' }, sel, h('button', { type: 'button', class: 'secondary', onclick: () => guarded(async () => {
    const r = await api('POST', `${IA}/extractions`, { documentId: doc.id, parser: sel.value });
    flash(r.data.alreadyRequested ? 'An extraction of this document is already queued.' : 'Extraction queued. The worker will run it shortly.');
    location.hash = `#/ingest/extractions/${r.data.id}`;
  }) }, 'Extract'));
}

async function extractionView(id) {
  const { data: x } = await api('GET', `${IA}/extractions/${id}`);
  const [doc, output] = await Promise.all([
    api('GET', `/api/v1/source-documents/${x.documentId}`).then((r) => r.data).catch(() => null),
    x.outputSha256 ? api('GET', `${IA}/extractions/${id}/output`).then((r) => r.data) : null,
  ]);

  const issueList = (title, cls, severity) => {
    const items = x.issues.filter((i) => i.severity === severity);
    if (!items.length) return null;
    return h('div', {}, h('strong', {}, title), h('ul', { class: `issues ${cls}` },
      items.map((i) => h('li', {}, i.message, i.field ? h('span', { class: 'muted' }, ` (${i.field})`) : null))));
  };

  const note = h('input', { name: 'note', placeholder: 'Note (required, recorded permanently)', size: 50 });
  const decide = (action, message) => guarded(async () => {
    if (!note.value.trim()) throw new Error('A note is required.');
    await api('POST', `${IA}/extractions/${id}/${action}`, { note: note.value });
    flash(message);
    route();
  });
  const rejectButton = h('button', { type: 'button', class: 'danger', onclick: () => decide('reject', 'Extraction rejected.') }, 'Reject');

  let actions = null;
  if (x.status === 'pending') {
    actions = h('div', {}, h('p', { class: 'muted' }, 'The worker has not finished this extraction yet.'),
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'secondary', onclick: () => route() }, 'Refresh')));
  } else if (x.status === 'quarantined') {
    actions = h('div', {},
      h('p', {}, 'Quarantined: the content is plausible but unusual. Check it against the original document. Release it only if it is correct; the note records why.'),
      h('div', { class: 'actions' }, note,
        h('button', { type: 'button', onclick: () => decide('release', 'Released from quarantine.') }, 'Release'), rejectButton));
  } else if (x.status === 'ready') {
    const labelInput = h('input', { name: 'versionLabel', value: x.version?.label ?? '', required: true });
    const basis = h('select', { name: 'commencementBasis' },
      [['on_date', 'On the date'], ['first_full_pay_period_on_or_after', 'First full pay period on or after']].map(([v, t]) => h('option', { value: v }, t)));
    if (x.version?.commencementBasis) basis.value = x.version.commencementBasis;
    const summary = h('input', { name: 'changeSummary', placeholder: 'Change summary (optional)' });
    const form = h('form', { class: 'grid', onsubmit: (e) => {
      e.preventDefault();
      guarded(async () => {
        const body = { versionLabel: labelInput.value, commencementBasis: basis.value };
        if (summary.value.trim()) body.changeSummary = summary.value.trim();
        const r = await api('POST', `${IA}/extractions/${id}/propose`, body);
        flash('Draft version created. It now needs review and publication by a second person.');
        location.hash = `#/versions/${r.data.version.id}`;
      });
    } },
    h('label', {}, 'Version label', labelInput), h('label', {}, 'Commencement', basis), h('label', {}, 'Change summary', summary),
    h('button', { type: 'submit', disabled: !x.instrument?.id }, 'Create draft version'));
    actions = h('div', {},
      x.instrument?.id ? null : h('p', {}, 'Instrument ', h('code', {}, x.instrument?.code ?? '?'), ' is not in the knowledgebase. ', h('a', { href: '#/instruments' }, 'Create it'), ' first, then request a new extraction.'),
      h('p', { class: 'muted' }, 'Creating a draft does not publish anything. Effective dates come from the document.'),
      form, h('div', { class: 'actions' }, note, rejectButton));
  } else if (x.status === 'proposed') {
    actions = h('p', {}, 'Proposed as draft version ', h('a', { href: `#/versions/${x.proposedVersionId}` }, x.proposedVersionId.slice(0, 8)), ' on ', fmtTime(x.proposedAt), '.');
  } else if (x.status === 'auto_published') {
    const unreviewed = x.autoPublication?.outcome === 'published_unreviewed';
    actions = h('p', {}, 'Published automatically as version ', h('a', { href: `#/versions/${x.proposedVersionId}` }, x.proposedVersionId.slice(0, 8)),
      ' on ', fmtTime(x.proposedAt),
      unreviewed ? [', ', badge('unreviewed'), x.autoPublication.instrumentCreated ? ' (the instrument was created for it)' : '', '. Review it on the version page, or withdraw it.']
        : ' under a co-signed policy. To undo it, withdraw that version.');
  }
  const ap = x.autoPublication;
  const autoBox = ap && ap.outcome === 'not_eligible'
    ? h('div', {}, h('strong', {}, 'Not published automatically'),
      h('p', { class: 'muted' }, 'The database refused automatic publication:'),
      h('ul', { class: 'issues quarantine' }, ap.reasons.map((r) => h('li', {}, r))),
      x.status === 'ready' ? h('p', { class: 'muted' }, 'People can still review it and create a draft below.') : null)
    : null;

  const history = [
    x.releasedAt ? h('li', {}, `Released ${fmtTime(x.releasedAt)}: ${x.releaseNote}`) : null,
    x.rejectedAt ? h('li', {}, `Rejected ${fmtTime(x.rejectedAt)}: ${x.rejectionNote}`) : null,
  ].filter(Boolean);

  const c = x.comparison ?? {};
  const diffOut = h('div');
  const comparison = c.changeClass ? h('section', {}, h('h2', {}, 'Compared with the published knowledgebase'),
    c.changeClass === 'initial'
      ? h('p', {}, 'No published version of this instrument is in effect on ', x.effectiveFrom, '. This would be the first.')
      : h('p', {}, badge(c.changeClass), ' compared with ', h('a', { href: `#/versions/${c.previousVersionId}` }, c.previousVersionLabel), ` (in effect from ${c.previousEffectiveFrom}).`),
    c.rateChanges?.length ? table([
      { label: 'Component', render: (r) => h('code', {}, r.key) },
      { label: 'Name', render: (r) => r.name },
      { label: 'Basis', render: (r) => r.rateBasis.replaceAll('_', ' ') },
      { label: 'From', num: true, render: (r) => r.from },
      { label: 'To', num: true, render: (r) => r.to },
      { label: 'Change', num: true, render: (r) => r.difference },
      { label: '%', num: true, render: (r) => r.changePercent ?? '—' },
    ], c.rateChanges) : null,
    c.rateChangesTruncated ? h('p', { class: 'muted' }, 'Only the first rate changes are listed.') : null,
    c.previousVersionId ? h('div', { class: 'actions' }, h('button', { type: 'button', class: 'secondary', onclick: () => guarded(async () => {
      const r = await api('GET', `${IA}/extractions/${id}/diff`);
      diffOut.replaceChildren(renderDiff(r.data.diff));
    }) }, 'Show full comparison')) : null,
    diffOut) : null;

  const viewer = doc && INLINE_TYPES.includes(doc.mediaType)
    ? h('iframe', { src: `/api/v1/source-documents/${doc.id}/content`, title: 'Original source document' })
    : h('p', { class: 'muted' }, doc ? h('a', { href: `/api/v1/source-documents/${doc.id}/content?download=1` }, `Download original (${doc.mediaType})`) : 'Document unavailable.');

  show(
    h('p', {}, h('a', { href: '#/ingest' }, '← Ingestion')),
    h('h1', {}, 'Extraction ', badge(x.status), ' ', x.declaredSynthetic ? badge('synthetic') : ''),
    h('section', {},
      h('p', {}, 'Parser ', h('code', {}, x.parser), x.parserVersion ? ` ${x.parserVersion}` : '', ' · ',
        x.trigger === 'change' ? 'run automatically on a detected change' : 'requested by staff', ' · requested ', fmtTime(x.requestedAt),
        ' · completed ', fmtTime(x.completedAt)),
      h('p', {}, 'Document: ', docLink(x.documentId, x.document.filename ?? x.documentId.slice(0, 8)), ' · sha256 ', h('code', {}, x.document.sha256.slice(0, 16), '…')),
      x.instrument ? h('p', {}, 'Instrument: ', h('code', {}, `${x.instrument.type} ${x.instrument.code}`), x.instrument.title ? ` — ${x.instrument.title}` : '',
        x.instrument.id ? ' · ' : ' · not in the knowledgebase', x.instrument.id ? h('a', { href: `#/instruments/${x.instrument.id}` }, 'open') : null) : null,
      x.version ? h('p', {}, 'Version stated by the document: ', x.version.label ?? '(no label)', ' · effective ', x.version.effectiveFrom, ' → ', x.version.effectiveTo ?? 'open-ended') : null,
      x.counts ? h('p', { class: 'muted' }, Object.entries(x.counts).map(([k, n]) => `${k}: ${n}`).join(' · ')) : null,
      issueList('Errors (the extraction cannot be used)', 'errors', 'error'),
      issueList('Needs a decision (quarantine)', 'quarantine', 'quarantine'),
      issueList('Warnings', 'notes', 'warning'),
      x.issues.length === 0 && x.status !== 'pending' ? h('p', { class: 'muted' }, 'No validation issues.') : null,
      history.length ? h('ul', { class: 'issues notes' }, history) : null,
      autoBox,
      actions),
    comparison,
    h('div', { class: 'split' },
      h('section', {}, h('h2', {}, 'Original source'), viewer),
      h('section', {}, h('h2', {}, 'Extracted output'), output ? h('pre', { class: 'json' }, JSON.stringify(output, null, 2)) : h('p', { class: 'muted' }, 'No output.'))),
  );
}

// ------------------------------------------------------------ audit

async function auditView() {
  const { data } = await api('GET', '/api/v1/admin/audit-events?limit=200');
  show(h('h1', {}, 'Platform audit log'), h('section', {}, table([
    { label: 'When', render: (e) => fmtTime(e.occurredAt) },
    { label: 'Action', render: (e) => h('code', {}, e.action) },
    { label: 'Outcome', render: (e) => e.outcome },
    { label: 'Actor', render: (e) => e.actorUserId ?? e.actorType },
    { label: 'Target', render: (e) => (e.targetType ? `${e.targetType} ${e.targetId ?? ''}` : '—') },
  ], data)));
}

// ------------------------------------------------------------ operations (ADR-0031)

const CHECK_LABELS = {
  worker: 'Worker running',
  queue: 'Jobs on time',
  errors: 'No recent errors',
};

const age = (seconds) => {
  if (seconds === null || seconds === undefined) return '—';
  if (seconds < 120) return `${seconds} s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)} min`;
  return `${Math.round(seconds / 3600)} h`;
};

async function operationsView() {
  const showResolved = sessionStorage.getItem('aw-admin-errors') === 'resolved';
  const [{ data: s }, { data: errors }] = await Promise.all([
    api('GET', '/api/v1/admin/operations'),
    api('GET', `/api/v1/admin/operations/errors?status=${showResolved ? 'resolved' : 'open'}&limit=200`),
  ]);
  const setFilter = (resolved) => { sessionStorage.setItem('aw-admin-errors', resolved ? 'resolved' : 'open'); route(); };
  const resolve = (e) => guarded(async () => {
    await api('POST', `/api/v1/admin/operations/errors/${e.id}/resolve`);
    flash('Marked as dealt with. It opens again if it happens again.');
    await route();
  });
  const t = s.thresholds;
  show(
    h('h1', {}, 'Operations'),
    h('section', {},
      h('h2', {}, 'Checks'),
      h('p', { class: 'muted' }, `An uptime monitor sees the same checks at /health/checks. A worker counts as stopped after ${t.workerStaleSeconds} s without checking in; jobs are late after ${t.queueDelayMinutes} min; errors count for ${t.errorWindowHours} h unless marked dealt with.`),
      h('ul', {}, Object.entries(s.checks).map(([k, v]) => h('li', {}, h('span', { class: `badge ${v}` }, v), ' ', CHECK_LABELS[k] ?? k)))),
    h('section', {},
      h('h2', {}, 'Workers'),
      table([
        { label: 'Worker', render: (w) => h('code', {}, w.workerId) },
        { label: 'Queues', render: (w) => w.queues.join(', ') },
        { label: 'Version', render: (w) => w.version ?? '—' },
        { label: 'Started', render: (w) => fmtTime(w.startedAt) },
        { label: 'Last checked in', render: (w) => h('span', {}, fmtTime(w.seenAt), ' ', h('span', { class: `badge ${w.current ? 'ok' : 'problem'}` }, w.current ? 'running' : 'stopped')) },
      ], s.workers)),
    h('section', {},
      h('h2', {}, 'Queues'),
      table([
        { label: 'Queue', render: (q) => h('code', {}, q.queue) },
        { label: 'Waiting', num: true, render: (q) => q.pending },
        { label: 'Running', num: true, render: (q) => q.running },
        { label: 'Late', num: true, render: (q) => (q.overdue ? h('span', { class: 'badge problem' }, q.overdue) : 0) },
        { label: 'Longest wait', render: (q) => age(q.oldestWaitingSeconds) },
        { label: 'Served', render: (q) => (q.served ? 'yes' : h('span', { class: 'muted' }, 'no running worker takes this queue')) },
      ], s.queues),
      h('p', { class: 'muted' }, `Events not yet passed on: ${s.outbox.undispatched}${s.outbox.undispatched ? ` (oldest ${age(s.outbox.oldestSeconds)})` : ''}.`)),
    h('section', {},
      h('h2', {}, 'Jobs that gave up (last 7 days)'),
      table([
        { label: 'Job type', render: (j) => h('code', {}, j.jobType) },
        { label: 'Count', num: true, render: (j) => j.count },
        { label: 'Last', render: (j) => fmtTime(j.lastAt) },
      ], s.failedJobs)),
    h('section', {},
      h('h2', {}, 'Error reports'),
      h('p', { class: 'muted' }, 'Where AwardWise failed, never what it was working on. Find the full message in the logs by the request id.'),
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: showResolved ? 'secondary' : null, onclick: () => setFilter(false) }, `Open (${s.errorReports.open})`),
        h('button', { type: 'button', class: showResolved ? null : 'secondary', onclick: () => setFilter(true) }, 'Dealt with')),
      table([
        { label: 'Where', render: (e) => h('div', {}, h('code', {}, e.location), h('div', { class: 'muted' }, `${e.service} ${e.kind}`)) },
        { label: 'Error', render: (e) => h('div', {}, h('code', {}, e.errorName), e.errorCode ? h('span', { class: 'muted' }, ` ${e.errorCode}`) : null,
          e.frames.length ? h('ul', { class: 'frames' }, e.frames.map((f) => h('li', {}, h('code', {}, f)))) : null) },
        { label: 'Times', num: true, render: (e) => e.occurrences },
        { label: 'First / last seen', render: (e) => h('div', {}, fmtTime(e.firstSeenAt), h('br'), fmtTime(e.lastSeenAt), e.reopenedAt ? h('div', { class: 'badge problem' }, 'happened again') : null) },
        { label: 'Request id', render: (e) => (e.lastRequestId ? h('code', {}, e.lastRequestId) : '—') },
        { label: '', render: (e) => (e.resolvedAt
          ? h('span', { class: 'muted' }, `Dealt with ${fmtTime(e.resolvedAt)} by ${who(e.resolvedBy)}`)
          : h('button', { type: 'button', onclick: () => resolve(e) }, 'Mark dealt with')) },
      ], errors)),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'secondary', onclick: () => route() }, 'Refresh')),
  );
}

// ------------------------------------------------------------ notifications

async function refreshUnread() {
  const el = document.getElementById('unread');
  try {
    const { data } = await api('GET', '/api/v1/notifications/summary');
    el.textContent = data.unread > 99 ? '99+' : String(data.unread);
    el.hidden = data.unread === 0;
  } catch {
    el.hidden = true;
  }
}

/** Same-origin paths only. */
const safeLink = (link) => (typeof link === 'string' && /^\/[A-Za-z0-9#?_.~-]/.test(link) && !link.startsWith('//') ? link : null);

async function notificationsView() {
  const unreadOnly = sessionStorage.getItem('aw-admin-board') !== 'all';
  const { data, meta } = await api('GET', `/api/v1/notifications?limit=100${unreadOnly ? '&unread=true' : ''}`);
  const setFilter = (all) => { sessionStorage.setItem('aw-admin-board', all ? 'all' : 'unread'); route(); };
  const mark = (n, read) => guarded(async () => {
    await api('POST', `/api/v1/notifications/${n.id}/${read ? 'read' : 'unread'}`);
    await refreshUnread();
    await route();
  });
  const rows = data.map((n) => {
    const link = safeLink(n.link);
    const open = async (e) => {
      e.preventDefault();
      if (!n.readAt) await api('POST', `/api/v1/notifications/${n.id}/read`).catch(() => {});
      await refreshUnread();
      location.href = link;
    };
    return h('li', { class: n.readAt ? 'read' : 'unread' },
      h('div', {}, h('strong', {}, n.title), h('div', {}, n.body), h('div', { class: 'muted' }, fmtTime(n.createdAt))),
      h('div', { class: 'actions' },
        link ? h('a', { href: link, onclick: open }, 'Open') : null,
        h('button', { type: 'button', class: 'secondary', onclick: () => mark(n, !n.readAt) }, n.readAt ? 'Mark unread' : 'Mark read')));
  });
  show(h('h1', {}, 'Notifications'), h('section', {},
    h('div', { class: 'actions' },
      h('div', { class: 'tabs' },
        h('button', { type: 'button', 'aria-selected': String(unreadOnly), onclick: () => setFilter(false) }, `Unread (${meta.unread})`),
        h('button', { type: 'button', 'aria-selected': String(!unreadOnly), onclick: () => setFilter(true) }, 'All')),
      h('button', { type: 'button', class: 'secondary', disabled: meta.unread === 0, onclick: () => guarded(async () => {
        await api('POST', '/api/v1/notifications/read-all');
        await refreshUnread();
        await route();
      }) }, 'Mark all as read'),
      h('a', { href: '/account/#/notifications' }, 'Email settings')),
    rows.length ? h('ul', { class: 'board' }, rows) : h('p', { class: 'muted' }, unreadOnly ? 'You are all caught up.' : 'No notifications yet.')));
}

// ------------------------------------------------------------ router

const ROUTES = [
  [/^#\/sources\/([0-9a-f-]{36})$/, (m) => sourceView(m[1])],
  [/^#\/sources$/, () => sourcesView()],
  [/^#\/instruments\/([0-9a-f-]{36})$/, (m) => instrumentView(m[1])],
  [/^#\/instruments$/, () => instrumentsView()],
  [/^#\/versions\/([0-9a-f-]{36})$/, (m) => versionView(m[1])],
  [/^#\/rule-sets\/([0-9a-f-]{36})$/, (m) => ruleSetView(m[1])],
  [/^#\/ingest\/feeds\/([0-9a-f-]{36})$/, (m) => feedView(m[1])],
  [/^#\/ingest\/runs\/([0-9a-f-]{36})$/, (m) => runView(m[1])],
  [/^#\/ingest\/changes\/([0-9a-f-]{36})$/, (m) => changeView(m[1])],
  [/^#\/ingest\/extractions\/([0-9a-f-]{36})$/, (m) => extractionView(m[1])],
  [/^#\/ingest$/, () => ingestView()],
  [/^#\/audit$/, () => auditView()],
  [/^#\/operations$/, () => operationsView()],
  [/^#\/notifications$/, () => notificationsView()],
];

async function route() {
  const hash = location.hash || '#/instruments';
  for (const [re, view] of ROUTES) {
    const m = re.exec(hash);
    if (m) {
      try {
        await view(m);
      } catch (err) {
        if (err.status === 401) return loginView();
        if (err.status === 404) {
          show(h('section', {}, h('h1', {}, 'Not available'), h('p', {}, 'This area is for AwardWise staff, or the item does not exist.')));
          return;
        }
        flash(err.message, 'error');
      }
      return;
    }
  }
  location.hash = '#/instruments';
}


/** The password was right; the account also needs a code (ADR-0032). */
function secondFactorStep(onDone) {
  const form = h('form', { class: 'grid' },
    field('Code from your authenticator app, or a recovery code', 'code', { required: true, autocomplete: 'one-time-code', inputmode: 'numeric', maxlength: 20 }),
    h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Continue'), h('a', { href: '/account/#/sign-in' }, 'Start again')));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    guarded(async () => {
      const r = await api('POST', '/api/v1/identity/second-factor/verify', formData(form));
      csrf = r.data.csrfToken;
      await onDone();
    });
  });
  return form;
}

async function boot() {
  try {
    const r = await api('GET', '/api/v1/identity/me');
    me = r.data.user;
    csrf = r.data.csrfToken;
    if (r.data.staffNeedsSecondFactor || !r.data.platformRole) {
      document.getElementById('nav').hidden = true;
      show(h('section', {}, h('h1', {}, 'Staff pages'), r.data.staffNeedsSecondFactor
        ? [h('p', {}, 'AwardWise staff pages need two-step verification.'),
          h('p', {}, r.data.secondFactor.enabled
            ? ['This session signed in before it was turned on. ', h('a', { href: '/account/#/sign-in' }, 'Sign in again'), '.']
            : ['Turn it on in ', h('a', { href: '/account/#/account' }, 'your account'), ', then come back.'])]
        : h('p', {}, 'This account is not an AwardWise staff account.')));
      return;
    }
    document.getElementById('whoami').textContent = me.email;
    document.getElementById('nav').hidden = false;
    refreshUnread();
    setInterval(() => { if (document.visibilityState === 'visible') refreshUnread(); }, 60_000);
    await route();
  } catch (err) {
    if (err.status === 401) loginView();
    else flash(err.message, 'error');
  }
}

window.addEventListener('hashchange', route);
boot();
