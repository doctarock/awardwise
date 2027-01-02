// Payroll (Milestone 013, ADR-0028): connect a source, import pay lines and
// timesheets through a column mapping, map pay codes, match employees, and
// assess a pay run. Read-only towards every payroll system.
import {
  badge, category, facts, field, flash, flashAfter, fmtDate, fmtTime, guarded, h, inlineAction, link, money, orgBase, orgGet, orgPatch, orgPost,
  pageHead, personName, section, select, show, state, submitting, table, textarea,
} from '../ui.js';

const MANAGE = 'payroll.manage';
const CATEGORY_LABELS = [
  ['ordinary', 'Ordinary hours'], ['penalty', 'Penalty rates'], ['overtime', 'Overtime'], ['casual_loading', 'Casual loading'],
  ['minimum_engagement', 'Minimum engagement top-up'], ['allowance', 'Allowance'], ['unitemised', 'Unitemised (a total)'],
  ['excluded', 'Not pay for the award (super, tax, reimbursements)'],
];
const CAPABILITY_LABELS = { pay_runs: 'Pay runs and their periods', pay_lines: 'Pay lines by pay code', timesheets: 'Timesheets (shift start and end, breaks)', employees: 'Employee details', pay_codes: 'The pay code list' };
const categoryLabel = (c) => CATEGORY_LABELS.find(([k]) => k === c)?.[1] ?? 'Not mapped';
const KIND_LABELS = { pay_lines: 'Pay lines', timesheets: 'Timesheets', pay_lines_csv: 'Pay lines file', timesheets_csv: 'Timesheets file', provider_sync: 'Provider sync' };
const BLOCKER_SHORT = { unmatched: 'Not matched', unmapped_pay_codes: 'Unmapped pay codes', period_too_long: 'Period over 62 days', negative_pay_code: 'A pay code below zero' };

/** The first record of a CSV text: its column headers (quotes understood). */
function headersOf(text) {
  const out = [];
  let field = '';
  let quoted = false;
  const src = text.startsWith('﻿') ? text.slice(1) : text;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i++; } else if (ch === '"') quoted = false; else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(field.trim()); field = ''; } else if (ch === '\n' || ch === '\r') break;
    else field += ch;
  }
  out.push(field.trim());
  return out.filter((x, i) => x || i < out.length - 1);
}

const attentionBadges = (c) => [
  c.attention?.unmappedPayCodes ? badge('warn', `${c.attention.unmappedPayCodes} pay code(s) to map`) : null,
  c.attention?.unmatchedEmployees ? badge('warn', `${c.attention.unmatchedEmployees} employee(s) to match`) : null,
];

// ---------------------------------------------------------------- overview

export async function payrollView() {
  const [connections, payRuns, providers] = await Promise.all([orgGet('/payroll/connections'), orgGet('/payroll/pay-runs'), orgGet('/payroll/providers')]);
  const canManage = state.can(MANAGE);
  let create = null;
  if (canManage) {
    // Every provider is listed; those not available here cannot be chosen, and say why (ADR-0037).
    const options = providers.providers.map((p) => h('option', { value: p.provider, disabled: p.availability !== 'available' }, p.availability === 'available' ? p.name : `${p.name} (not available yet)`));
    const form = h('form', { class: 'inline' },
      h('label', {}, 'Source', h('select', { name: 'provider' }, options)),
      field('Name', 'label', { required: true, maxlength: 100, placeholder: 'e.g. Payroll export' }),
      h('button', { type: 'submit' }, 'Connect'));
    form.addEventListener('submit', submitting(form, async (input) => {
      const c = await orgPost('/payroll/connections', input);
      flashAfter(c.provider === 'csv' ? 'Connected. Import a file to bring in a pay run.' : 'Connection added. Sign in to the provider to let AwardWise read its pay runs.');
      location.hash = link(`payroll/connections/${c.id}`);
    }));
    const unavailable = providers.providers.filter((p) => p.availability !== 'available');
    create = section('Connect a payroll source',
      h('p', { class: 'muted' }, 'AwardWise only reads payroll data: nothing is ever sent to your payroll system. Export a pay run as CSV from any payroll system and import it here, mapping its columns once, or sign in to a payroll provider so AwardWise can read its pay runs.'),
      form,
      unavailable.length ? h('ul', { class: 'items' }, unavailable.map((p) => h('li', {}, h('div', {}, h('strong', {}, p.name), h('div', { class: 'muted' }, p.reason))))) : null);
  }
  show(
    pageHead('Payroll'),
    section('Connections', table([
      { label: 'Name', render: (c) => h('a', { href: link(`payroll/connections/${c.id}`) }, c.label) },
      { label: 'Source', render: (c) => (c.provider === 'csv' ? 'CSV file' : providerName(providers, c.provider)) },
      { label: 'Status', render: (c) => badge(c.status === 'active' ? 'ok' : 'muted', c.status) },
      { label: 'Last import', render: (c) => (c.lastSync ? `${fmtTime(c.lastSync.at)} · ${KIND_LABELS[c.lastSync.kind] ?? c.lastSync.kind}` : '—') },
      { label: 'Needs attention', render: (c) => attentionBadges(c) },
    ], connections, 'No payroll source is connected yet.')),
    create,
    section('Pay runs', payRunTable(payRuns)),
  );
}

function payRunTable(runs) {
  return table([
    { label: 'Period', render: (r) => h('a', { href: link(`payroll/pay-runs/${r.id}`) }, `${fmtDate(r.periodStart)} – ${fmtDate(r.periodEnd)}`) },
    { label: 'Pay run', render: (r) => (r.externalId.startsWith('period:') ? h('span', { class: 'muted' }, 'by period') : r.externalId) },
    { label: 'Paid', render: (r) => fmtDate(r.paymentDate) },
    { label: 'Source', render: (r) => r.connectionLabel ?? '—' },
    { label: 'Employees', num: true, render: (r) => r.employees },
    { label: 'Shifts', num: true, render: (r) => r.shifts },
    { label: 'Total', num: true, render: (r) => money(r.total) },
  ], runs, 'No pay runs imported yet.');
}

// ---------------------------------------------------------------- one connection

const providerName = (providers, key) => providers.providers.find((p) => p.provider === key)?.name ?? key;

export async function connectionView(id) {
  const [c, codes, employees, runs, payRuns, providers] = await Promise.all([
    orgGet(`/payroll/connections/${id}`), orgGet(`/payroll/connections/${id}/pay-codes`), orgGet(`/payroll/connections/${id}/employees`),
    orgGet(`/payroll/sync-runs?connectionId=${id}`), orgGet(`/payroll/pay-runs?connectionId=${id}`), orgGet('/payroll/providers'),
  ]);
  const canManage = state.can(MANAGE) && c.status === 'active';
  const reload = () => connectionView(id);
  const isProvider = c.provider !== 'csv';
  const signIn = h('button', { type: 'button', class: c.authorisation?.signedIn ? 'secondary' : null, onclick: (e) => guarded(async () => {
    const { url } = await orgPost(`/payroll/connections/${id}/authorise`);
    location.assign(url);
  }, e.currentTarget) }, c.authorisation?.signedIn ? 'Sign in again' : `Sign in to ${providerName(providers, c.provider)}`);
  const syncNow = h('button', { type: 'button', onclick: (e) => guarded(async () => {
    await orgPost(`/payroll/connections/${id}/sync`);
    flash('Sync started. Refresh this page in a minute to see it.');
  }, e.currentTarget) }, 'Sync now');
  const actions = canManage ? [
    isProvider ? (c.authorisation?.signedIn ? syncNow : null) : h('a', { class: 'button', href: link(`payroll/connections/${id}/import`) }, 'Import a file'),
    isProvider ? signIn : null,
    inlineAction('Rename', { fields: [() => field('Name', 'label', { required: true, maxlength: 100, value: c.label })], onSubmit: async (input) => { await orgPatch(`/payroll/connections/${id}`, input); flash('Renamed.'); await reload(); } }),
    inlineAction('Disconnect', { fields: [() => h('p', { class: 'muted' }, 'Nothing more can be imported. The history and pay runs stay.')], submitLabel: 'Disconnect', onSubmit: async () => { await orgPost(`/payroll/connections/${id}/disconnect`); flashAfter('Disconnected. The history is kept.'); await reload(); } }),
  ] : [];

  const caps = Object.keys(CAPABILITY_LABELS).filter((k) => c.capabilities?.[k]).map((k) => [k, c.capabilities[k]]);
  show(
    pageHead(c.label, ...actions),
    section(null, facts([
      ['Source', c.provider === 'csv' ? 'CSV file from any payroll system' : providerName(providers, c.provider)],
      ['Status', badge(c.status === 'active' ? 'ok' : 'muted', c.status)],
      isProvider ? ['Signed in', c.authorisation?.signedIn ? `${c.authorisation.providerAccount ? `${c.authorisation.providerAccount}, ` : ''}since ${fmtTime(c.authorisation.authorisedAt)}` : badge('warn', 'Not signed in to the provider yet')] : null,
      ['Connected', fmtTime(c.createdAt)],
      c.disconnectedAt ? ['Disconnected', fmtTime(c.disconnectedAt)] : null,
      ['Needs attention', attentionBadges(c).filter(Boolean).length ? attentionBadges(c) : 'Nothing'],
    ])),
    section('What this connection reads',
      h('p', { class: 'muted' }, c.capabilitiesDiscoveredAt ? `Discovered ${fmtTime(c.capabilitiesDiscoveredAt)}. Read-only: nothing is written to your payroll system.` : 'Not known yet: the provider is asked at the first sync. Read-only: nothing is written to your payroll system.'),
      h('ul', { class: 'items' }, caps.map(([k, v]) => h('li', {}, h('div', {}, h('strong', {}, CAPABILITY_LABELS[k] ?? k.replaceAll('_', ' ')), h('div', { class: 'muted' }, v.detail)), badge(v.available ? 'ok' : 'muted', v.available ? (v.how === 'upload' ? 'by upload' : 'yes') : 'no'))))),
    payCodesSection(codes, canManage, reload),
    employeesSection(employees, canManage, reload),
    section('Pay runs', payRunTable(payRuns)),
    section('Import history', table([
      { label: 'When', render: (r) => fmtTime(r.startedAt) },
      { label: 'Kind', render: (r) => KIND_LABELS[r.kind] ?? r.kind },
      { label: 'Status', render: (r) => badge(r.status === 'succeeded' ? 'ok' : r.status === 'failed' ? 'bad' : 'warn', r.status) },
      { label: 'Rows', num: true, render: (r) => r.counts?.rows ?? '—' },
      { label: 'Pay runs', num: true, render: (r) => (r.counts?.payRuns === undefined ? '—' : `${r.counts.payRuns}${r.counts.payRunsReplaced ? ` (${r.counts.payRunsReplaced} replaced)` : ''}`) },
      { label: 'File', render: (r) => (r.kind === 'provider_sync'
        ? (r.error ? h('span', { class: 'status-bad' }, r.error) : `${r.counts?.payRuns ?? 0} pay run(s) read`)
        : h('a', { href: `${orgBase()}/payroll/sync-runs/${r.id}/payloads/0`, title: 'The exact file received' }, 'Download')) },
    ], runs, 'Nothing imported yet.')),
  );
}

function payCodesSection(codes, canManage, reload) {
  const unmapped = codes.filter((x) => x.status === 'unmapped').length;
  return section('Pay codes',
    h('p', { class: 'muted' }, 'Each pay code is mapped once to what it pays for. A new code is never guessed: a pay run with an unmapped code is not assessed until it is mapped.'),
    unmapped ? h('p', { class: 'status-bad' }, `${unmapped} pay code(s) not mapped yet.`) : null,
    table([
      { label: 'Code', render: (x) => h('code', {}, x.code) },
      { label: 'Name', render: (x) => x.name ?? '—' },
      { label: 'Maps to', render: (x) => (x.status === 'unmapped' ? badge('warn', 'Not mapped') : categoryLabel(x.category)) },
      { label: '', render: (x) => (canManage ? inlineAction(x.status === 'unmapped' ? 'Map' : 'Change', {
        fields: [() => select('Maps to', 'category', CATEGORY_LABELS, { value: x.category ?? 'ordinary' })], submitLabel: 'Save',
        onSubmit: async (input) => { await orgPost(`/payroll/pay-codes/${x.id}/mapping`, { category: input.category }); flash(`${x.code} mapped.`); await reload(); },
      }) : null) },
    ], codes, 'No pay codes yet; they are collected from imported pay lines.'));
}

function employeesSection(matches, canManage, reload) {
  const unmatched = matches.filter((m) => !m.employmentId).length;
  return section('Employees',
    h('p', { class: 'muted' }, 'People in the files are matched to employments by employee number when exactly one employment fits; otherwise choose here.'),
    unmatched ? h('p', { class: 'status-bad' }, `${unmatched} employee(s) not matched yet.`) : null,
    table([
      { label: 'In the file', render: (m) => [h('code', {}, m.externalId), m.externalName ? ` ${m.externalName}` : ''] },
      { label: 'Employment', render: (m) => (m.employee ? h('a', { href: link(`employees/${m.employee.id}`) }, `${personName(m.employee)}${m.employee.employeeNumber ? ` (${m.employee.employeeNumber})` : ''}`) : badge('warn', 'Not matched')) },
      { label: 'How', render: (m) => ({ employee_number: 'Employee number', person: 'Chosen by a person' }[m.matchMethod] ?? '—') },
      { label: '', render: (m) => (canManage ? matchAction(m, reload) : null) },
    ], matches, 'No employees yet; they are collected from imported files.'));
}

function matchAction(m, reload) {
  const wrap = h('span', {});
  const open = h('button', { type: 'button', class: 'secondary', onclick: () => guarded(async () => {
    const employments = await orgGet('/employments?status=all');
    const options = [['', 'Not matched'], ...employments.map((e) => [e.id, `${personName(e.employee)}${e.employee.employeeNumber ? ` (${e.employee.employeeNumber})` : ''} · ${e.positionTitle ?? e.employmentType} from ${fmtDate(e.startDate)}`])];
    const form = h('form', { class: 'inline' }, select('Employment', 'employmentId', options, { value: m.employmentId ?? '' }),
      h('button', { type: 'submit' }, 'Save'), h('button', { type: 'button', class: 'link', onclick: () => wrap.replaceChildren(open) }, 'Cancel'));
    form.addEventListener('submit', submitting(form, async (input) => {
      await orgPost(`/payroll/employee-matches/${m.id}`, { employmentId: input.employmentId || null });
      flash(input.employmentId ? `${m.externalId} matched.` : `${m.externalId} unmatched.`);
      await reload();
    }));
    wrap.replaceChildren(form);
  }) }, m.employmentId ? 'Change' : 'Match');
  wrap.append(open);
  return wrap;
}

// ---------------------------------------------------------------- import

export async function payrollImportView(id, q) {
  const [c, providers] = await Promise.all([orgGet(`/payroll/connections/${id}`), orgGet('/payroll/providers')]);
  let kind = q.get('kind') === 'timesheets' ? 'timesheets' : 'pay_lines';
  const fields = () => providers.importKinds[kind];
  const result = h('div', {});
  const mappingBox = h('div', {});
  const text = textarea('…or paste CSV', 'csv', { rows: 8, spellcheck: 'false', class: 'mono' });
  const area = text.querySelector('textarea');
  const file = h('input', { type: 'file', name: 'file', accept: '.csv,text/csv' });
  let filename = null;

  const renderMapping = () => {
    const headers = area.value.trim() ? headersOf(area.value) : [];
    if (!headers.length) {
      mappingBox.replaceChildren(h('p', { class: 'muted' }, 'Choose a file to map its columns.'));
      return;
    }
    const saved = c.mappings?.[kind] ?? {};
    const lower = new Map(headers.map((x) => [x.toLowerCase(), x]));
    mappingBox.replaceChildren(
      h('h3', {}, 'Columns'),
      h('p', { class: 'muted' }, 'For each item, choose the column in your file that holds it. Required items are marked. The mapping is kept for the next file.'),
      h('div', { class: 'grid' }, fields().map((f) => {
        const preset = saved[f.field] && lower.has(saved[f.field].toLowerCase()) ? lower.get(saved[f.field].toLowerCase()) : lower.get(f.field.toLowerCase()) ?? '';
        return select(`${f.label}${f.required ? ' (required)' : ''}`, `map.${f.field}`, [['', '— not in this file —'], ...headers.map((x) => [x, x])], { value: preset });
      })),
      h('h3', {}, 'Pay period'),
      h('p', { class: 'muted' }, 'Only if the file has no period columns: the period every row belongs to. Dates as YYYY-MM-DD or DD/MM/YYYY.'),
      h('div', { class: 'grid' }, field('Period start', 'periodStart', { placeholder: 'e.g. 03/08/2026' }), field('Period end', 'periodEnd', { placeholder: 'e.g. 09/08/2026' }), field('Payment date (optional)', 'paymentDate')),
    );
  };

  const kindSelect = select('What the file holds', 'kind', [['pay_lines', 'Pay lines (employee, pay code, amount)'], ['timesheets', 'Timesheets (employee, shift start and end, break times)']], { value: kind });
  kindSelect.querySelector('select').addEventListener('change', (e) => { kind = e.target.value; renderMapping(); result.replaceChildren(); });
  file.addEventListener('change', () => guarded(async () => {
    const f = file.files[0];
    if (!f) return;
    if (f.size > 900_000) throw new Error('The file is larger than 900 KB. Export a smaller date range.');
    area.value = await f.text();
    filename = f.name;
    renderMapping();
  }));
  area.addEventListener('change', renderMapping);

  const form = h('form', { class: 'stack wide' }, kindSelect, h('label', {}, 'Choose a CSV file', file), text, mappingBox,
    h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'secondary' }, 'Check'), h('button', { type: 'button', id: 'do-import' }, 'Import')));

  const payload = (dryRun) => {
    const mapping = {};
    let period = null;
    for (const el of form.elements) {
      if (el.name?.startsWith('map.') && el.value) mapping[el.name.slice(4)] = el.value;
    }
    const v = (n) => form.elements[n]?.value?.trim() || null;
    if (v('periodStart') || v('periodEnd')) period = { start: v('periodStart') ?? '', end: v('periodEnd') ?? '', paymentDate: v('paymentDate') };
    return { kind, csv: area.value, filename, mapping, period, dryRun };
  };
  const run = (dryRun) => guarded(async () => {
    if (!area.value.trim()) throw new Error('Choose a file or paste CSV first.');
    try {
      const r = await orgPost(`/payroll/connections/${id}/imports`, payload(dryRun));
      if (dryRun) result.replaceChildren(checkResult(r));
      else {
        flashAfter(`Imported ${r.rows} row(s) into ${r.payRuns.length} pay run(s).${r.payCodes?.unmapped.length ? ` ${r.payCodes.unmapped.length} pay code(s) need mapping.` : ''}`);
        location.hash = link(`payroll/connections/${id}`);
      }
    } catch (err) {
      if (err.status === 400) result.replaceChildren(section('Nothing was imported', h('p', { class: 'status-bad' }, err.message)));
      else throw err;
    }
  });
  form.addEventListener('submit', (e) => { e.preventDefault(); run(true); });
  form.querySelector('#do-import').addEventListener('click', () => run(false));
  renderMapping();

  show(
    pageHead(`Import into ${c.label}`, h('a', { class: 'button secondary', href: link(`payroll/connections/${id}`) }, 'Back')),
    section(null,
      h('p', {}, 'Export a pay run from your payroll system as CSV. The import is all or nothing: if any row has a problem, nothing is added. Check first. The file is kept exactly as received.'),
      h('details', {}, h('summary', {}, 'How values are read'), h('ul', {},
        h('li', {}, 'Dates: YYYY-MM-DD or DD/MM/YYYY (never month first).'),
        h('li', {}, 'Times: 24-hour HH:MM. A shift whose end time is earlier than its start ends the next day.'),
        h('li', {}, 'Amounts: at most 2 decimal places; $ and thousands separators are fine. Nothing is rounded.'),
        h('li', {}, 'Unpaid breaks: as times, e.g. 12:00-12:30; 15:00-15:10. Break minutes alone are not enough, because when a break is taken changes the penalty that applies.'),
        h('li', {}, 'Importing the same pay run again replaces its rows; the earlier file stays in the history.'))),
      form),
    result,
  );
}

function checkResult(r) {
  return section(r.valid ? 'Ready to import' : 'Problems found',
    h('p', { class: r.valid ? 'status-ok' : 'status-bad' }, r.valid
      ? `${r.rows} row(s) in ${r.payRuns.length} pay run(s) can be imported.`
      : `${r.problems.length} problem(s). Fix them and check again; nothing has been imported.`),
    r.problems.length ? table([
      { label: 'Line', render: (p) => p.line || '—' }, { label: 'Item', render: (p) => p.field ?? '—' }, { label: 'Problem', render: (p) => p.message },
    ], r.problems.slice(0, 200)) : null,
    r.warnings?.length ? h('ul', {}, r.warnings.map((w) => h('li', { class: 'notice' }, w))) : null,
    r.payRuns.length ? [h('h3', {}, 'Pay runs'), table([
      { label: 'Pay run', render: (x) => (x.externalId.startsWith('period:') ? 'by period' : x.externalId) },
      { label: 'Period', render: (x) => `${fmtDate(x.periodStart)} – ${fmtDate(x.periodEnd)}` },
      { label: 'Paid', render: (x) => fmtDate(x.paymentDate) },
      { label: '', render: (x) => (x.replaces ? badge('warn', 'replaces the earlier import') : badge('ok', 'new')) },
    ], r.payRuns)] : null,
    r.payCodes ? h('p', {}, `${r.payCodes.seen} pay code(s); new: ${r.payCodes.new.join(', ') || 'none'}; to map: ${r.payCodes.unmapped.join(', ') || 'none'}.`) : null,
    h('p', {}, `${r.employees.seen} employee(s); matched by employee number now: ${r.employees.matchedNow}; to match by hand: ${r.employees.unmatched.map((e) => e.externalId).join(', ') || 'none'}.`),
  );
}

// ---------------------------------------------------------------- one pay run

export async function payRunView(id) {
  const run = await orgGet(`/payroll/pay-runs/${id}`);
  const canAssess = state.can('compliance.manage');
  const results = h('div', {});
  const assessable = run.employees.filter((e) => e.match?.employmentId && !e.blockers.length);
  const assess = canAssess && run.employees.some((e) => e.match?.employmentId)
    ? h('button', { type: 'button', onclick: (e) => guarded(async () => {
      const r = await orgPost(`/payroll/pay-runs/${id}/assessments`, {});
      results.replaceChildren(section('Assessment results',
        h('p', { class: r.notAssessed ? 'status-bad' : 'status-ok' }, `${r.assessed} assessed; ${r.notAssessed} not assessed.`),
        table([
          { label: 'Employee', render: (x) => run.employees.find((m) => m.match?.employmentId === x.employmentId)?.match?.employee ? personName(run.employees.find((m) => m.match?.employmentId === x.employmentId).match.employee) : x.employmentId },
          { label: 'Result', render: (x) => (x.assessmentId ? h('a', { href: link(`assessments/${x.assessmentId}`) }, category(x.overall)) : h('span', { class: 'status-bad' }, x.problem.message)) },
          { label: 'Minimum', num: true, render: (x) => money(x.expectedTotal) },
          { label: 'Paid', num: true, render: (x) => money(x.paidTotal) },
          { label: 'Difference', num: true, render: (x) => money(x.difference) },
        ], r.results)));
    }, e.target) }, `Assess ${assessable.length ? `${assessable.length} ready employee(s)` : 'matched employees'}`)
    : null;

  show(
    pageHead(`Pay run ${fmtDate(run.periodStart)} – ${fmtDate(run.periodEnd)}`, assess, h('a', { class: 'button secondary', href: link(`payroll/connections/${run.connectionId}`) }, run.connectionLabel)),
    section(null, facts([
      ['Pay run', run.externalId.startsWith('period:') ? 'Identified by its period' : run.externalId],
      ['Payment date', fmtDate(run.paymentDate)],
      ['From', run.sources.length ? h('ul', { class: 'plain' }, run.sources.map((s) => h('li', {}, `${KIND_LABELS[s.kind] ?? s.kind}: ${s.source}, imported ${fmtTime(s.importedAt)} `, h('a', { href: `${orgBase()}/payroll/sync-runs/${s.syncRunId}/payloads/0` }, 'download'), h('div', { class: 'muted mono' }, `SHA-256 ${s.sha256}`)))) : '—'],
    ])),
    results,
    section('Employees',
      h('p', { class: 'muted' }, 'Pay is assessed as one item per mapped pay code; codes mapped as not pay for the award are left out. Hours come from the timesheets imported for this pay run.'),
      table([
        { label: 'In the file', render: (e) => [h('code', {}, e.externalId), e.externalName ? ` ${e.externalName}` : ''] },
        { label: 'Employment', render: (e) => (e.match?.employee ? h('a', { href: link(`employees/${e.match.employee.id}`) }, personName(e.match.employee)) : badge('warn', 'Not matched')) },
        { label: 'Hours', num: true, render: (e) => (e.shifts.length ? `${e.workedHours} (${e.shifts.length} shift${e.shifts.length === 1 ? '' : 's'})` : '—') },
        { label: 'Total', num: true, render: (e) => money(e.total) },
        { label: 'By category', render: (e) => h('ul', { class: 'plain' }, Object.entries(e.byCategory).map(([k, v]) => h('li', {}, `${k === 'unmapped' ? 'Not mapped' : categoryLabel(k)}: ${money(v)}`))) },
        { label: 'Assessment', render: (e) => (e.blockers.length
          ? h('ul', { class: 'plain' }, e.blockers.map((b) => h('li', { title: b.text }, badge('warn', BLOCKER_SHORT[b.code] ?? b.code))))
          : e.assessment ? h('a', { href: link(`assessments/${e.assessment.id}`) }, category(e.assessment.overall)) : h('span', { class: 'muted' }, 'Ready')) },
      ], run.employees, 'No rows in this pay run.')),
    run.employees.some((e) => e.blockers.some((b) => b.code === 'unmapped_pay_codes' || b.code === 'unmatched'))
      ? section(null, h('p', {}, 'Map pay codes and match employees on the ', h('a', { href: link(`payroll/connections/${run.connectionId}`) }, 'connection page'), ', then come back to assess.'))
      : null,
  );
}
