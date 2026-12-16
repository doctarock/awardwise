// Workforce: the employments overview, one employee's page, and CSV import.
import {
  badge, category, EMPLOYMENT_TYPES, ENGAGEMENTS, facts, field, flash, flashAfter, fmtDate, fmtTime, formData, guarded, h, inlineAction, label, link,
  noteField, orgBase, orgGet, orgPatch, orgPost, pageHead, personName, section, select, show, state, submitting, table, textarea, today,
} from '../ui.js';

const STATUS = [['current', 'Current employments'], ['future', 'Starting later'], ['ended', 'Ended employments'], ['all', 'All employments'], ['none', 'Employees without an employment']];

function employeeForm(onSubmit, e = {}) {
  const form = h('form', { class: 'grid' },
    field('Given name', 'givenName', { required: true, maxlength: 100, value: e.givenName ?? '' }),
    field('Family name', 'familyName', { required: true, maxlength: 100, value: e.familyName ?? '' }),
    field('Preferred name (optional)', 'preferredName', { maxlength: 100, value: e.preferredName ?? '' }),
    field('Employee number (optional)', 'employeeNumber', { maxlength: 50, value: e.employeeNumber ?? '' }),
    field('Contact email (optional)', 'contactEmail', { type: 'email', value: e.contactEmail ?? '' }),
    e.id ? select('Status', 'status', [['active', 'Active'], ['inactive', 'Inactive']], { value: e.status }) : null,
    h('div', {}, h('button', { type: 'submit' }, e.id ? 'Save' : 'Add employee')));
  form.addEventListener('submit', submitting(form, (input) => {
    const out = { givenName: input.givenName, familyName: input.familyName };
    for (const k of ['preferredName', 'employeeNumber', 'contactEmail']) out[k] = input[k] || null;
    if (input.status) out.status = input.status;
    return onSubmit(out);
  }));
  return form;
}

async function workplaceOptions() {
  const wps = (await orgGet('/workplaces?status=active')) ?? [];
  return [['', '— none —'], ...wps.map((w) => [w.id, w.name])];
}

function employmentForm(onSubmit, workplaces, e = {}) {
  const form = h('form', { class: 'grid' },
    field('Position title', 'positionTitle', { maxlength: 200, value: e.positionTitle ?? '' }),
    select('Employment type', 'employmentType', EMPLOYMENT_TYPES, { required: true, value: e.employmentType ?? 'full_time' }),
    select('Engagement', 'engagement', ENGAGEMENTS, { value: e.engagement ?? 'ongoing' }),
    select('Workplace', 'workplaceId', workplaces, { value: e.workplaceId ?? '' }),
    field('Start date', 'startDate', { type: 'date', required: true, value: e.startDate ?? today() }),
    field('End date (optional)', 'endDate', { type: 'date', value: e.endDate ?? '' }),
    h('div', {}, h('button', { type: 'submit' }, e.id ? 'Save employment' : 'Add employment')));
  form.addEventListener('submit', submitting(form, (input) => onSubmit({
    positionTitle: input.positionTitle || null, employmentType: input.employmentType, engagement: input.engagement,
    workplaceId: input.workplaceId || null, startDate: input.startDate, endDate: input.endDate || null,
  })));
  return form;
}

export async function workforceView(q) {
  const status = STATUS.some(([k]) => k === q.get('status')) ? q.get('status') : 'current';
  const search = q.get('q') ?? '';
  const unclassified = q.get('unclassified') === '1';
  const params = new URLSearchParams({ status });
  if (search) params.set('q', search);
  let rows = await orgGet(`/employments?${params}`);
  if (unclassified) rows = rows.filter((r) => r.id && r.classification === null);
  const canManage = state.can('employees.manage');
  const withClass = state.can('classification.read');
  const withCompliance = state.can('compliance.read');

  const filters = h('form', { class: 'filters' },
    select('Show', 'status', STATUS, { value: status }),
    field('Search', 'q', { type: 'search', value: search, placeholder: 'Name, number or position' }),
    withClass ? h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'unclassified', checked: unclassified }), 'Only without a classification') : null,
    h('button', { type: 'submit', class: 'secondary' }, 'Apply'));
  filters.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = formData(filters);
    const p = new URLSearchParams({ status: f.status });
    if (f.q) p.set('q', f.q);
    if (f.unclassified) p.set('unclassified', '1');
    location.hash = link(`workforce?${p}`);
  });

  const columns = [
    { label: 'Employee', render: (r) => [h('a', { href: link(`employees/${r.employee.id}`) }, personName(r.employee)), r.employee.employeeNumber ? h('div', { class: 'muted' }, `#${r.employee.employeeNumber}`) : null, r.employee.status === 'inactive' ? badge('inactive') : null] },
  ];
  if (status !== 'none') {
    columns.push(
      { label: 'Position', render: (r) => [r.positionTitle ?? '—', h('div', { class: 'muted' }, label(EMPLOYMENT_TYPES, r.employmentType), r.workplaceName ? ` · ${r.workplaceName}` : '')] },
      { label: 'Dates', render: (r) => `${fmtDate(r.startDate)} – ${r.endDate ? fmtDate(r.endDate) : 'ongoing'}` },
    );
    if (withClass) columns.push({ label: 'Classification', render: (r) => (r.classification
      ? [r.classification.classificationKey, h('div', { class: 'muted' }, `${r.classification.instrumentCode ?? ''} from ${fmtDate(r.classification.effectiveFrom)}`)]
      : [badge('missing', 'none confirmed'), r.openClassificationRequests ? h('div', { class: 'muted' }, `${r.openClassificationRequests} open request(s)`) : null]) });
    if (withCompliance) columns.push({ label: 'Latest assessment', render: (r) => (r.latestAssessment
      ? [h('a', { href: link(`assessments/${r.latestAssessment.id}`) }, category(r.latestAssessment.overall)), h('div', { class: 'muted' }, `${fmtDate(r.latestAssessment.periodStart)} – ${fmtDate(r.latestAssessment.periodEnd)}`)]
      : h('span', { class: 'muted' }, '—')) });
  }

  show(
    pageHead('Workforce',
      canManage ? h('a', { class: 'button secondary', href: link('workforce/import') }, 'Import from CSV') : null,
      h('a', { class: 'button secondary', href: `${orgBase()}/reports/workforce.csv` }, 'Export CSV')),
    section(null, filters, h('p', { class: 'muted' }, `${rows.length} shown${rows.length === 1000 ? ' (the first 1,000; narrow the search)' : ''}.`), table(columns, rows, 'Nothing matches.')),
    canManage ? h('section', {}, h('details', {}, h('summary', {}, 'Add an employee'),
      employeeForm(async (input) => {
        const e = (await orgPost('/employees', input));
        flashAfter(`${personName(e)} added. Add their employment next.`);
        location.hash = link(`employees/${e.id}`);
      }))) : null,
  );
}

// ---------------------------------------------------------------- one employee

export async function employeeView(employeeId) {
  const emp = await orgGet(`/employees/${employeeId}`);
  const reload = () => employeeView(employeeId);
  const canManage = state.can('employees.manage');
  const [links, invitations, workplaces] = await Promise.all([orgGet('/employment-links'), orgGet('/invitations'), canManage ? workplaceOptions() : []]);
  const wpName = new Map(workplaces.map(([id, n]) => [id, n]));
  const link0 = (links ?? []).find((l) => l.employeeId === employeeId && ['claimed', 'verified'].includes(l.status));
  const invite = (invitations ?? []).find((i) => i.employeeId === employeeId && ['sending', 'sent'].includes(i.status));

  const employments = emp.employments;
  const perEmployment = await Promise.all(employments.map(async (e) => ({
    e,
    requests: state.can('classification.read') ? await orgGet(`/classification-requests?employmentId=${e.id}`) : null,
    assessments: state.can('compliance.read') ? await orgGet(`/assessments?employmentId=${e.id}`) : null,
  })));

  const account = link0
    ? [badge(link0.status), ' ', link0.claimant?.displayName ?? '', link0.status === 'claimed' ? [' — ', h('a', { href: link('people') }, 'decide the claim')] : null]
    : invite ? [badge('invited'), h('span', { class: 'muted' }, ` ${invite.email}, ${invite.status === 'sent' ? `expires ${fmtTime(invite.expiresAt)}` : 'sending'}`)]
      : h('span', { class: 'muted' }, 'Not connected');

  show(
    pageHead(personName(emp), h('a', { class: 'button secondary', href: link('workforce') }, 'Back to workforce')),
    section('Details',
      facts([
        ['Name', `${emp.givenName} ${emp.familyName}`], emp.preferredName ? ['Preferred name', emp.preferredName] : null,
        ['Employee number', emp.employeeNumber], ['Contact email', emp.contactEmail], ['Status', badge(emp.status)], ['AwardWise account', account],
      ]),
      canManage && !link0 ? h('div', { class: 'actions' }, inlineAction(invite ? 'Re-send invitation' : 'Invite to AwardWise', {
        submitLabel: 'Send invitation', fields: [() => h('label', {}, 'Email', h('input', { name: 'email', type: 'email', required: true, value: emp.contactEmail ?? '' }))],
        onSubmit: async ({ email }) => { await orgPost(`/employees/${employeeId}/invitations`, { email }); flash(`Invitation sent to ${email}.`); await reload(); },
      })) : null,
      canManage ? h('details', {}, h('summary', {}, 'Edit details'), employeeForm(async (input) => {
        await orgPatch(`/employees/${employeeId}`, input);
        flash('Saved.');
        await reload();
      }, emp)) : null),
    perEmployment.map(({ e, requests, assessments }) => employmentSection(e, requests, assessments, { canManage, workplaces, wpName, reload, employeeId })),
    employments.length ? null : section('Employment', h('p', { class: 'muted' }, 'No employment recorded yet.')),
    canManage ? h('section', {}, h('details', { open: employments.length === 0 }, h('summary', {}, 'Add an employment'),
      employmentForm(async (input) => {
        await orgPost(`/employees/${employeeId}/employments`, input);
        flash('Employment added.');
        await reload();
      }, workplaces))) : null,
  );
}

function employmentSection(e, requests, assessments, { canManage, workplaces, wpName, reload, employeeId }) {
  const ended = e.endDate && e.endDate < today();
  const open = (requests ?? []).filter((r) => r.status === 'open');
  const progression = h('div', {}, h('p', { class: 'muted' }, 'Loading progression…'));
  if (state.can('classification.read') && !ended) loadProgression(e.id, progression);
  else progression.replaceChildren();
  return section(`${e.positionTitle ?? 'Employment'} (${label(EMPLOYMENT_TYPES, e.employmentType)})`,
    facts([
      ['Dates', `${fmtDate(e.startDate)} – ${e.endDate ? fmtDate(e.endDate) : 'ongoing'}`], ['Engagement', label(ENGAGEMENTS, e.engagement)],
      ['Workplace', e.workplaceId ? (wpName.get(e.workplaceId) ?? 'archived workplace') : null],
    ]),
    h('div', { class: 'actions' },
      state.can('classification.manage') ? h('a', { class: 'button secondary', href: link(`classification/new?employmentId=${e.id}`) }, 'Classify') : null,
      state.can('compliance.manage') ? h('a', { class: 'button secondary', href: link(`compliance/new?employmentId=${e.id}`) }, 'Assess a pay period') : null),
    requests ? [h('h3', {}, 'Classification'), table([
      { label: 'Requested', render: (r) => h('a', { href: link(`classification/${r.id}`) }, fmtTime(r.createdAt)) },
      { label: 'As at', render: (r) => fmtDate(r.asAt) },
      { label: 'Status', render: (r) => badge(r.status) },
      { label: 'Top candidate', render: (r) => topCandidate(r.assessment) },
    ], requests, 'No classification requests.'), open.length ? h('p', { class: 'muted' }, `${open.length} request(s) still open.`) : null] : null,
    assessments ? [h('h3', {}, 'Assessments'), table([
      { label: 'Period', render: (a) => h('a', { href: link(`assessments/${a.id}`) }, `${fmtDate(a.periodStart)} – ${fmtDate(a.periodEnd)}`) },
      { label: 'Result', render: (a) => category(a.overall) },
      { label: 'Status', render: (a) => badge(a.status) },
    ], assessments, 'No pay periods assessed.')] : null,
    progression,
    canManage ? h('details', {}, h('summary', {}, 'Edit employment'), employmentForm(async (input) => {
      await orgPatch(`/employees/${employeeId}/employments/${e.id}`, input);
      flash('Employment saved.');
      await reload();
    }, workplaces, e)) : null,
  );
}

export function topCandidate(assessment) {
  const c = assessment?.candidates?.[0];
  if (!c) return '—';
  return [c.title ?? c.classificationKey, ' ', badge(c.outcome), assessment.ambiguous ? h('div', { class: 'muted' }, 'Ambiguous: a person must choose') : null];
}

async function loadProgression(employmentId, el) {
  try {
    const p = await orgGet(`/employments/${employmentId}/progression`);
    if (!p) return el.replaceChildren();
    el.replaceChildren(h('h3', {}, 'Progression'), progressionBlock(p, employmentId));
  } catch (err) {
    el.replaceChildren(h('h3', {}, 'Progression'), h('p', { class: 'muted' }, err.message));
  }
}

function progressionBlock(p, employmentId) {
  const canReview = state.can('classification.manage');
  return h('div', {},
    h('p', {}, 'Currently ', h('strong', {}, p.current.title), ` since ${fmtDate(p.current.since)}.`),
    p.kbReviewStatus === 'unreviewed' ? h('p', { class: 'notice' }, 'Based on award data not yet reviewed by AwardWise staff.') : null,
    p.notes?.map((n) => h('p', { class: 'muted' }, n)),
    p.paths.map((path) => h('div', { class: 'path' },
      h('p', {}, 'To ', h('strong', {}, path.toTitle), ' ', badge(path.status), path.estimatedDate ? ` — estimated ${fmtDate(path.estimatedDate)}` : '', h('span', { class: 'muted' }, ` (clause ${path.clauseKey})`)),
      path.estimate ? h('p', { class: 'muted' }, path.estimate) : null,
      table([
        { label: 'Requirement', render: (r) => [r.requirement, h('div', { class: 'muted' }, `clause ${r.clauseKey}`)] },
        { label: 'Status', render: (r) => badge(r.status) },
        { label: 'Why', render: (r) => r.explanation },
        { label: '', render: (r) => (canReview && ['competency', 'qualification'].includes(r.type) && r.status !== 'satisfied' ? inlineAction('Record review', {
          submitLabel: 'Record',
          fields: [
            () => select('Outcome', 'outcome', [['accepted', 'Accepted'], ['needs_more', 'Needs more'], ['rejected', 'Not accepted']]),
            noteField('Note', false),
          ],
          onSubmit: async ({ outcome, note }) => {
            await orgPost(`/employments/${employmentId}/progression/reviews`, { pathId: path.pathId, requirementId: r.id, outcome, note: note || null });
            flashAfter('Review recorded.');
            location.hash = `${location.hash.split('?')[0]}?r=${Date.now()}`;
          },
        }) : null) },
      ], path.requirements))));
}

// ---------------------------------------------------------------- import

const SAMPLE = 'employeeNumber,givenName,familyName,contactEmail,positionTitle,employmentType,startDate\nE100,Sam,Example,sam@example.test,Storeperson,full_time,2026-07-01\n';

export async function importView() {
  const result = h('div', {});
  const form = h('form', { class: 'stack wide' },
    h('label', {}, 'Choose a CSV file', h('input', { type: 'file', name: 'file', accept: '.csv,text/csv' })),
    textarea('…or paste CSV', 'csv', { rows: 10, spellcheck: 'false', class: 'mono', placeholder: SAMPLE }),
    h('div', { class: 'actions' },
      h('button', { type: 'submit', name: 'check', value: 'check', class: 'secondary' }, 'Check'),
      h('button', { type: 'button', id: 'do-import' }, 'Import')));
  const file = form.querySelector('input[type="file"]');
  const text = form.querySelector('textarea');
  file.addEventListener('change', () => guarded(async () => {
    const f = file.files[0];
    if (!f) return;
    if (f.size > 900_000) throw new Error('The file is larger than 900 KB. Split it into smaller files.');
    text.value = await f.text();
  }));
  const run = (dryRun) => guarded(async () => {
    if (!text.value.trim()) throw new Error('Choose a file or paste CSV first.');
    try {
      const r = await orgPost('/employees/import', { csv: text.value, dryRun });
      if (dryRun) result.replaceChildren(checkResult(r));
      else {
        flashAfter(`Imported ${r.employees} employee(s) and ${r.employments} employment(s).`);
        location.hash = link('workforce?status=all');
      }
    } catch (err) {
      if (err.status === 422 || err.status === 400) result.replaceChildren(section('Nothing was imported', h('p', { class: 'status-bad' }, err.message)));
      else throw err;
    }
  });
  form.addEventListener('submit', (e) => { e.preventDefault(); run(true); });
  form.querySelector('#do-import').addEventListener('click', () => run(false));

  show(
    pageHead('Import employees', h('a', { class: 'button secondary', href: link('workforce') }, 'Back to workforce')),
    section(null,
      h('p', {}, 'One employee per row, with a header row. Up to 1,000 rows. The import is all or nothing: if any row has a problem, nothing is added. Check first to see the problems.'),
      h('details', {}, h('summary', {}, 'Columns'), table([{ label: 'Column', render: (c) => h('code', {}, c[0]) }, { label: 'Meaning', render: (c) => c[1] }], [
        ['givenName, familyName', 'Required.'], ['preferredName, employeeNumber, contactEmail', 'Optional. Employee numbers must be unique.'],
        ['employmentType', 'full_time, part_time or casual. Give it with startDate to add an employment.'],
        ['startDate, endDate', 'YYYY-MM-DD.'], ['engagement', 'ongoing (default), fixed_term, apprenticeship or traineeship.'],
        ['positionTitle', 'Optional.'], ['workplace', 'The name of an active workplace, exactly as in Organisation settings.'],
      ])),
      form),
    result,
  );
}

function checkResult(r) {
  return section(r.valid ? 'Ready to import' : 'Problems found',
    h('p', { class: r.valid ? 'status-ok' : 'status-bad' }, r.valid
      ? `${r.employees} employee(s) and ${r.employments} employment(s) can be imported.`
      : `${r.problems.length} problem(s). Fix them and check again; nothing has been imported.`),
    r.problems.length ? table([
      { label: 'Line', render: (p) => p.line }, { label: 'Column', render: (p) => p.field ?? '—' }, { label: 'Problem', render: (p) => p.message },
    ], r.problems.slice(0, 200)) : null,
    r.valid && r.preview.length ? [h('h3', {}, 'First rows'), table([
      { label: 'Line', render: (x) => x.line },
      { label: 'Employee', render: (x) => `${x.employee.givenName} ${x.employee.familyName}` },
      { label: 'Number', render: (x) => x.employee.employeeNumber ?? '—' },
      { label: 'Employment', render: (x) => (x.employment ? `${label(EMPLOYMENT_TYPES, x.employment.employmentType)} from ${fmtDate(x.employment.startDate)}` : '—') },
    ], r.preview)] : null);
}
