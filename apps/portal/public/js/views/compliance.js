// Compliance (ADR-0020): assessments of pay periods, their findings, and
// remediation. Wording follows the five finding categories; nothing here
// calls a possible discrepancy an underpayment.
import {
  badge, category, CATEGORY, facts, field, flash, flashAfter, fmtDate, fmtTime, formData, guarded, h, inlineAction, link, money, noteField,
  orgBase, orgGet, orgPost, pageHead, personName, section, select, show, state, submitting, table, textarea, today, unreviewedNote,
} from '../ui.js';

const PAY_CATEGORIES = [['ordinary', 'Ordinary hours'], ['penalty', 'Penalty rates'], ['overtime', 'Overtime'], ['casual_loading', 'Casual loading'],
  ['minimum_engagement', 'Minimum engagement'], ['allowance', 'Allowances'], ['unitemised', 'Total only (not itemised)']];
const REMEDIATION_STATUS = [['open', 'Open'], ['in_progress', 'In progress'], ['resolved', 'Resolved'], ['dismissed', 'Dismissed'], ['', 'All']];
const DISCREPANCY = new Set(['confirmed_discrepancy', 'potential_discrepancy']);
// How an assessment came about; one made by the employer needs no note.
const TRIGGER = { rule_change: 'reassessed after the award rules changed', manual_reassessment: 'reassessed on request' };

async function employmentsById() {
  const rows = (await orgGet('/employments?status=all')) ?? [];
  return { map: new Map(rows.map((e) => [e.id, e])), list: rows };
}
const who = (e) => (e ? h('a', { href: link(`employees/${e.employee.id}`) }, personName(e.employee)) : '—');

export async function complianceView(q) {
  const status = q.get('status') === 'superseded' ? 'superseded' : 'current';
  const overall = q.get('overall') ?? '';
  const [assessments, { map }] = await Promise.all([orgGet(`/assessments?status=${status}`), employmentsById()]);
  const rows = overall ? assessments.filter((a) => a.overall === overall) : assessments;
  const filters = h('form', { class: 'filters' },
    select('Assessments', 'status', [['current', 'Current'], ['superseded', 'Superseded']], { value: status }),
    select('Result', 'overall', [['', 'Any'], ...Object.entries(CATEGORY)], { value: overall }),
    h('button', { type: 'submit', class: 'secondary' }, 'Apply'));
  filters.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = formData(filters);
    location.hash = link(`compliance?status=${f.status}${f.overall ? `&overall=${f.overall}` : ''}`);
  });
  show(
    pageHead('Compliance',
      state.can('compliance.manage') ? h('a', { class: 'button', href: link('compliance/new') }, 'Assess a pay period') : null,
      h('a', { class: 'button secondary', href: `${orgBase()}/reports/assessments.csv` }, 'Export CSV')),
    section(null,
      h('p', { class: 'muted' }, 'Each assessment compares what was paid for one pay period with the award minimum calculated from the rules in effect. When the rules change, affected assessments are reassessed automatically with the same inputs.'),
      filters,
      table([
        { label: 'Employee', render: (a) => who(map.get(a.employmentId)) },
        { label: 'Period', render: (a) => h('a', { href: link(`assessments/${a.id}`) }, `${fmtDate(a.periodStart)} – ${fmtDate(a.periodEnd)}`) },
        { label: 'Result', render: (a) => [category(a.overall), a.kbReviewStatus === 'unreviewed' ? h('div', { class: 'muted' }, 'provisional: award data unreviewed') : null] },
        { label: 'Minimum', num: true, render: (a) => money(a.expectedTotal) },
        { label: 'Paid', num: true, render: (a) => money(a.paidTotal) },
        { label: 'Difference', num: true, render: (a) => (a.difference === null ? '—' : h('span', { class: Number(a.difference) < 0 ? 'status-bad' : '' }, money(a.difference))) },
        { label: 'Assessed', render: (a) => [fmtTime(a.createdAt), TRIGGER[a.trigger] ? h('div', { class: 'muted' }, TRIGGER[a.trigger]) : null] },
      ], rows, 'No assessments.')),
  );
}

// ---------------------------------------------------------------- one assessment

export async function assessmentView(id) {
  const [a, { map }] = await Promise.all([orgGet(`/assessments/${id}`), employmentsById()]);
  const reload = () => assessmentView(id);
  const canManage = state.can('compliance.manage');
  const e = map.get(a.employmentId);
  const remByFinding = new Map(a.remediations.map((r) => [r.findingId, r]));

  show(
    pageHead(`Pay period ${fmtDate(a.periodStart)} – ${fmtDate(a.periodEnd)}`, h('a', { class: 'button secondary', href: link('compliance') }, 'Back')),
    section(null,
      h('p', { class: 'result' }, category(a.overall)),
      facts([
        ['Employee', who(e)], ['Employment', e ? `${e.positionTitle ?? '—'} (${e.employmentType?.replace('_', ' ')})` : '—'],
        ['Calculated minimum', money(a.expectedTotal)], ['Paid', money(a.paidTotal)], ['Difference', money(a.difference)],
        ['Status', a.status === 'superseded' ? [badge('superseded'), ' by ', h('a', { href: link(`assessments/${a.supersededById}`) }, 'a later assessment')] : badge('current')],
        a.supersedesId ? ['Replaces', h('a', { href: link(`assessments/${a.supersedesId}`) }, 'an earlier assessment')] : null,
        ['Assessed', [fmtTime(a.createdAt), TRIGGER[a.trigger] ? ` (${TRIGGER[a.trigger]})` : '']],
        ['Shared with the employee', a.sharedWithEmployee
          ? [badge('shared'), ` ${fmtTime(a.sharedWithEmployee.sharedAt)}`, a.sharedWithEmployee.carried ? ' (the assessment it replaced was shared)' : '']
          : h('span', { class: 'muted' }, 'Not shared')],
        ['Record', h('span', { class: 'muted mono' }, `input ${a.audit.inputSha256.slice(0, 12)}… · result ${a.audit.resultSha256.slice(0, 12)}… · ${a.pins.engine}`)],
      ]),
      unreviewedNote(a.kbReviewStatus),
      a.ruleSetReviewStatus === 'unreviewed' ? h('p', { class: 'notice' }, 'The rules used were generated from the award data and have not yet been reviewed by AwardWise staff.') : null,
      canManage && a.status === 'current' ? h('div', { class: 'actions' }, h('button', { type: 'button', class: 'secondary', onclick: (ev) => guarded(async () => {
        const n = await orgPost(`/assessments/${id}/reassess`);
        flashAfter(n.changes?.changed ? 'Reassessed: the result changed.' : 'Reassessed with the rules in effect now: no change.');
        location.hash = link(`assessments/${n.id}`);
      }, ev.currentTarget) }, 'Reassess with current rules'),
      a.sharedWithEmployee ? null : inlineAction('Share with the employee', {
        submitLabel: 'Share it',
        fields: [() => h('span', { class: 'muted' }, 'The employee will see this assessment, its findings and the status of any remediation (not your notes). Sharing cannot be undone, and a reassessment of it is shared too.')],
        onSubmit: async () => { await orgPost(`/assessments/${id}/share`); flash('Shared with the employee. They have been told.'); await reload(); },
      })) : null),
    a.changes ? section('What changed in this reassessment', facts([
      ['Previous result', category(a.changes.previousOverall)], ['Result now', category(a.changes.overall)],
      ['Previous minimum', money(a.changes.previousExpected)], ['Minimum now', money(a.changes.expected)],
      ['Outcome', a.changes.changed ? 'The result changed.' : 'No change.'],
    ])) : null,
    section('Findings', h('ul', { class: 'findings' }, a.findings.map((f) => h('li', { class: f.category },
      h('div', {}, badge(f.category, CATEGORY[f.category]), ' ', h('strong', {}, f.title)),
      h('p', {}, f.detail),
      f.amount ? h('p', { class: 'muted' }, `Amount: ${money(f.amount)}`) : null,
      DISCREPANCY.has(f.category) ? remediationBlock(f, remByFinding.get(f.id), { canManage: canManage && a.status === 'current', reload }) : null)))),
    a.comparisons.length ? section('By pay category', table([
      { label: 'Category', render: (c) => PAY_CATEGORIES.find(([k]) => k === c.category)?.[1] ?? c.category },
      { label: 'Calculated', num: true, render: (c) => money(c.expected) },
      { label: 'Paid', num: true, render: (c) => money(c.paid) },
      { label: 'Difference', num: true, render: (c) => h('span', { class: c.short ? 'status-bad' : '' }, money(c.difference)) },
    ], a.comparisons)) : null,
    section('Calculation detail', h('details', {}, h('summary', {}, 'Show the inputs and the calculation trace'), h('div', { id: 'full' }, h('p', { class: 'muted' }, 'Loading…'))))
  );
  document.querySelector('#full')?.closest('details').addEventListener('toggle', async (ev) => {
    const box = document.querySelector('#full');
    if (!ev.target.open || box.dataset.loaded) return;
    box.dataset.loaded = '1';
    const full = await orgGet(`/assessments/${id}?full=true`);
    box.replaceChildren(calculationDetail(full));
  }, { once: false });
}

function calculationDetail(full) {
  const lines = full.result?.calculation?.lines ?? [];
  return h('div', {},
    h('h3', {}, 'Shifts'),
    table([
      { label: 'Start', render: (s) => s.start.replace('T', ' ') }, { label: 'End', render: (s) => s.end.replace('T', ' ') },
      { label: 'Unpaid breaks', render: (s) => (s.breaks ?? []).map((b) => `${b.start.slice(11)}–${b.end.slice(11)}`).join(', ') || '—' },
    ], full.input.shifts, 'No shifts.'),
    h('h3', {}, 'Pay recorded'),
    table([{ label: 'Category', render: (p) => p.category }, { label: 'Amount', num: true, render: (p) => money(p.amount) }, { label: 'Description', render: (p) => p.description ?? '' }], full.input.payItems, 'No pay recorded.'),
    lines.length ? [h('h3', {}, 'Calculated lines'), table([
      { label: 'Date', render: (l) => l.date ?? '' }, { label: 'Type', render: (l) => l.type }, { label: 'Clause', render: (l) => l.clauseKey ?? '' },
      { label: 'Detail', render: (l) => (l.hours ? `${l.hours} h at $${l.hourlyRate}${l.percentage && l.percentage !== '100' ? ` × ${l.percentage}%` : ''}` : l.quantity ? `${l.quantity} × $${l.unitAmount}` : '') },
      { label: 'Amount', num: true, render: (l) => money(l.amount) },
    ], lines)] : null,
    h('details', {}, h('summary', {}, 'Raw record (JSON)'), h('pre', { class: 'mono' }, JSON.stringify({ input: full.input, result: full.result }, null, 2))));
}

function remediationBlock(finding, r, { canManage, reload }) {
  const amountField = (value) => () => h('label', {}, 'Amount (optional)', h('input', { name: 'amount', inputmode: 'decimal', pattern: '\\d{1,10}(\\.\\d{1,2})?', value: value ?? '' }));
  if (!r) {
    return canManage ? h('div', { class: 'actions' }, inlineAction('Open remediation', {
      submitLabel: 'Open', fields: [amountField(finding.amount), noteField('Note (optional)', false)],
      onSubmit: async ({ amount, note }) => { await orgPost(`/findings/${finding.id}/remediation`, { amount: amount || null, note: note || null }); flash('Remediation opened.'); await reload(); },
    })) : h('p', { class: 'muted' }, 'No remediation opened.');
  }
  return h('div', { class: 'remediation' },
    h('p', {}, 'Remediation: ', badge(r.status), r.amount ? ` ${money(r.amount)}` : '', r.note ? h('span', { class: 'muted' }, ` — ${r.note}`) : null),
    r.resolutionNote ? h('p', { class: 'muted' }, `Closed ${fmtTime(r.closedAt)}: ${r.resolutionNote}`) : null,
    canManage ? remediationActions(r, reload) : null);
}

export function remediationActions(r, reload) {
  if (!['open', 'in_progress'].includes(r.status)) return null;
  const move = (action, text, required) => inlineAction(text, {
    cls: action === 'resolve' ? '' : 'secondary', submitLabel: text,
    fields: [noteField(required ? 'Note (required)' : 'Note (optional)', required)],
    onSubmit: async ({ note }) => { await orgPost(`/remediations/${r.id}/${action}`, { note: note || null }); flash('Updated.'); await reload(); },
  });
  return h('div', { class: 'actions' }, r.status === 'open' ? move('start', 'Start', false) : null, move('resolve', 'Mark resolved', true), move('dismiss', 'Dismiss', true));
}

// ---------------------------------------------------------------- new assessment

function shiftRow(values = {}) {
  const row = h('tr', {},
    h('td', {}, h('input', { type: 'date', name: 'date', required: true, value: values.date ?? '', 'aria-label': 'Date' })),
    h('td', {}, h('input', { type: 'time', name: 'start', required: true, value: values.start ?? '09:00', 'aria-label': 'Start' })),
    h('td', {}, h('input', { type: 'time', name: 'end', required: true, value: values.end ?? '17:00', 'aria-label': 'End' })),
    h('td', {}, h('input', { type: 'time', name: 'breakStart', value: values.breakStart ?? '', 'aria-label': 'Unpaid break start' })),
    h('td', {}, h('input', { type: 'time', name: 'breakEnd', value: values.breakEnd ?? '', 'aria-label': 'Unpaid break end' })),
    h('td', {}, h('button', { type: 'button', class: 'link', onclick: () => row.remove() }, 'Remove')));
  return row;
}
function payRow(values = {}) {
  const row = h('tr', {},
    h('td', {}, h('select', { name: 'category', 'aria-label': 'Category' }, PAY_CATEGORIES.map(([k, t]) => h('option', { value: k, selected: values.category === k }, t)))),
    h('td', {}, h('input', { name: 'amount', required: true, inputmode: 'decimal', pattern: '\\d{1,10}(\\.\\d{1,2})?', value: values.amount ?? '', 'aria-label': 'Amount', placeholder: '0.00' })),
    h('td', {}, h('input', { name: 'description', maxlength: 200, value: values.description ?? '', 'aria-label': 'Description' })),
    h('td', {}, h('button', { type: 'button', class: 'link', onclick: () => row.remove() }, 'Remove')));
  return row;
}
const rowValues = (tbody) => [...tbody.querySelectorAll('tr')].map((tr) => Object.fromEntries([...tr.querySelectorAll('input, select')].map((el) => [el.name, el.value])));

/** Shift times are local wall-clock times; a shift ending at or before its start ends the next day. */
function shiftsFrom(rows) {
  const nextDay = (d) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
  return rows.map((r, i) => {
    const endDate = r.end <= r.start ? nextDay(r.date) : r.date;
    const shift = { id: `s${i + 1}`, start: `${r.date}T${r.start}`, end: `${endDate}T${r.end}`, breaks: [] };
    if (r.breakStart && r.breakEnd) {
      const bs = r.breakStart < r.start ? nextDay(r.date) : r.date;
      const be = r.breakEnd < r.start ? nextDay(r.date) : r.date;
      shift.breaks.push({ start: `${bs}T${r.breakStart}`, end: `${be}T${r.breakEnd}` });
    }
    return shift;
  });
}

export async function newAssessmentView(q) {
  const { list } = await employmentsById();
  const choices = list.filter((e) => e.id);
  const shifts = h('tbody', {}, shiftRow());
  const pay = h('tbody', {}, payRow({ category: 'ordinary' }));
  const form = h('form', { class: 'stack wide' },
    h('div', { class: 'grid' },
      select('Employment', 'employmentId', choices.map((e) => [e.id, `${personName(e.employee)} — ${e.positionTitle ?? 'employment'}${e.classification ? ` (${e.classification.classificationKey})` : ' (no classification)'}`]), { required: true, value: q.get('employmentId') ?? '' }),
      field('Period start', 'periodStart', { type: 'date', required: true }),
      field('Period end', 'periodEnd', { type: 'date', required: true }),
      field('Public holidays in the period (YYYY-MM-DD, comma separated)', 'publicHolidays', { placeholder: 'e.g. 2026-12-25, 2026-12-26' })),
    h('h3', {}, 'Hours worked'),
    h('div', { class: 'table-wrap' }, h('table', { class: 'data edit' }, h('thead', {}, h('tr', {}, ['Date', 'Start', 'End', 'Unpaid break from', 'to', ''].map((t) => h('th', {}, t)))), shifts)),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'secondary', onclick: () => {
      const last = rowValues(shifts).at(-1);
      shifts.append(shiftRow(last ? { ...last, date: '' } : {}));
    } }, 'Add shift')),
    h('h3', {}, 'Pay for the period'),
    h('p', { class: 'muted' }, 'Itemise by category where the payslip does. A total alone can only show a possible discrepancy, not a confirmed one.'),
    h('div', { class: 'table-wrap' }, h('table', { class: 'data edit' }, h('thead', {}, h('tr', {}, ['Category', 'Amount', 'Description', ''].map((t) => h('th', {}, t)))), pay)),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'secondary', onclick: () => pay.append(payRow()) }, 'Add pay item')),
    h('details', {}, h('summary', {}, 'Advanced: shifts as JSON (e.g. with allowance claims)'),
      textarea('Shifts JSON (replaces the table above when filled)', 'shiftsJson', { rows: 6, class: 'mono', spellcheck: 'false' })),
    h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Assess')));
  form.addEventListener('submit', submitting(form, async (input) => {
    let shiftList = shiftsFrom(rowValues(shifts));
    if (input.shiftsJson.trim()) {
      try { shiftList = JSON.parse(input.shiftsJson); } catch { throw new Error('The shifts JSON is not valid JSON.'); }
    }
    const holidays = input.publicHolidays.split(',').map((s) => s.trim()).filter(Boolean);
    const payItems = rowValues(pay).filter((p) => p.amount).map((p) => ({ category: p.category, amount: p.amount, ...(p.description ? { description: p.description } : {}) }));
    const a = await orgPost(`/employments/${input.employmentId}/assessments`, { periodStart: input.periodStart, periodEnd: input.periodEnd, shifts: shiftList, payItems, publicHolidays: holidays });
    flashAfter('Assessed.');
    location.hash = link(`assessments/${a.id}`);
  }));
  show(
    pageHead('Assess a pay period', h('a', { class: 'button secondary', href: link('compliance') }, 'Back')),
    choices.length ? section(null,
      h('p', { class: 'muted' }, `A period of at most 62 days. The classification confirmed for the employment at the start of the period is used; without one, the result is "missing information". Today is ${fmtDate(today())}.`),
      form) : section(null, h('p', {}, 'There are no employments to assess yet.')),
  );
}

// ---------------------------------------------------------------- remediation

export async function remediationsView(q) {
  const status = q.has('status') ? q.get('status') : '';
  const rows = await orgGet(`/remediations${status ? `?status=${status}` : ''}`);
  const reload = () => remediationsView(q);
  const filters = h('form', { class: 'filters' }, select('Show', 'status', REMEDIATION_STATUS, { value: status }), h('button', { type: 'submit', class: 'secondary' }, 'Apply'));
  filters.addEventListener('submit', (e) => { e.preventDefault(); location.hash = link(`remediation?status=${formData(filters).status}`); });
  const canManage = state.can('compliance.manage');
  show(
    pageHead('Remediation', h('a', { class: 'button secondary', href: `${orgBase()}/reports/remediations.csv` }, 'Export CSV')),
    section(null,
      h('p', { class: 'muted' }, 'Putting right a discrepancy or possible discrepancy found in an assessment. Closing (resolved or dismissed) needs a note and is final.'),
      filters,
      table([
        { label: 'Employee', render: (r) => h('a', { href: link(`employees/${r.employee.id}`) }, personName(r.employee)) },
        { label: 'Finding', render: (r) => [badge(r.finding.category, CATEGORY[r.finding.category]), h('div', {}, h('a', { href: link(`assessments/${r.assessment.id}`) }, r.finding.title)),
          h('div', { class: 'muted' }, `${fmtDate(r.assessment.periodStart)} – ${fmtDate(r.assessment.periodEnd)}`)] },
        { label: 'Amount', num: true, render: (r) => money(r.amount) },
        { label: 'Status', render: (r) => [badge(r.status), r.resolutionNote ? h('div', { class: 'muted' }, r.resolutionNote) : r.note ? h('div', { class: 'muted' }, r.note) : null] },
        { label: 'Opened', render: (r) => fmtTime(r.createdAt) },
        { label: '', render: (r) => (canManage ? remediationActions(r, reload) : null) },
      ], rows, 'Nothing here.')),
  );
}
