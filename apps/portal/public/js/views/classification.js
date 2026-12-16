// Classification review (ADR-0018): requests, candidates, AI suggestions
// (labelled, never a decision) and decisions made by a person.
import {
  api, badge, facts, field, flash, flashAfter, fmtDate, fmtTime, formData, guarded, h, inlineAction, link, noteField, orgGet, orgPost,
  pageHead, personName, section, select, show, state, submitting, table, textarea, today, unreviewedNote,
} from '../ui.js';
import { topCandidate } from './workforce.js';

const STATUSES = [['open', 'Open'], ['confirmed', 'Confirmed'], ['rejected', 'Rejected'], ['withdrawn', 'Withdrawn'], ['', 'All']];
const OUTCOME_TEXT = { meets: 'meets the criteria', possible: 'possible (information missing)', does_not_meet: 'does not meet' };

async function lookups() {
  const [employments, instruments] = await Promise.all([orgGet('/employments?status=all'), api('GET', '/api/v1/instruments').then((r) => r.data)]);
  return { employments: new Map(employments.map((e) => [e.id, e])), instruments: new Map(instruments.map((i) => [i.id, i])), instrumentList: instruments, employmentList: employments };
}

const employmentText = (e) => (e ? `${personName(e.employee)} — ${e.positionTitle ?? 'employment'} from ${fmtDate(e.startDate)}` : 'An employment');

export async function classificationListView(q) {
  const status = q.has('status') ? q.get('status') : 'open';
  const [requests, { employments, instruments }] = await Promise.all([
    orgGet(`/classification-requests${status ? `?status=${status}` : ''}`), lookups(),
  ]);
  const filters = h('form', { class: 'filters' }, select('Show', 'status', STATUSES, { value: status }), h('button', { type: 'submit', class: 'secondary' }, 'Apply'));
  filters.addEventListener('submit', (e) => { e.preventDefault(); location.hash = link(`classification?status=${formData(filters).status}`); });
  show(
    pageHead('Classification', state.can('classification.manage') ? h('a', { class: 'button', href: link('classification/new') }, 'New request') : null),
    section(null,
      h('p', { class: 'muted' }, 'AwardWise lists the classifications whose recorded criteria fit the facts you give. It never decides: a person confirms the classification, with a reason when the criteria are not all met.'),
      filters,
      table([
        { label: 'Employee', render: (r) => { const e = employments.get(r.employmentId); return e ? h('a', { href: link(`employees/${e.employee.id}`) }, personName(e.employee)) : '—'; } },
        { label: 'Award', render: (r) => instruments.get(r.instrumentId)?.code ?? '—' },
        { label: 'As at', render: (r) => fmtDate(r.asAt) },
        { label: 'Top candidate', render: (r) => topCandidate(r.assessment) },
        { label: 'Status', render: (r) => [badge(r.status), r.kbReviewStatus === 'unreviewed' ? h('div', { class: 'muted' }, 'award data unreviewed') : null] },
        { label: '', render: (r) => h('a', { href: link(`classification/${r.id}`) }, r.status === 'open' && state.can('classification.manage') ? 'Review' : 'Open') },
      ], requests ?? [], 'No requests.')),
  );
}

// ---------------------------------------------------------------- new request

/** A catalogue: "not known" (absent = unknown, never assumed false) or the codes that apply (an empty list = known: none). */
function catalogueField(name, title, items) {
  const box = h('div', { class: 'codes' }, items.map((x) => h('label', { class: 'check' },
    h('input', { type: 'checkbox', name: `${name}:${x.code}` }), x.description, h('span', { class: 'muted' }, ` (${x.code}${x.clauseKey ? `, clause ${x.clauseKey}` : ''})`))));
  const fs = h('fieldset', {}, h('legend', {}, title),
    h('label', { class: 'check' }, h('input', { type: 'radio', name: `${name}:known`, value: 'no', checked: true }), 'Not known yet'),
    h('label', { class: 'check' }, h('input', { type: 'radio', name: `${name}:known`, value: 'yes' }), 'Known: tick all that apply (none ticked means none)'),
    box);
  const sync = () => { box.hidden = fs.querySelector(`input[name="${name}:known"]:checked`).value !== 'yes'; };
  fs.addEventListener('change', sync);
  sync();
  return fs;
}

function factsFrom(input, criteria) {
  const out = {};
  for (const [name, list] of [['duties', criteria.duties], ['qualifications', criteria.qualifications]]) {
    if (input[`${name}:known`] === 'yes') out[name] = list.filter((x) => input[`${name}:${x.code}`]).map((x) => x.code);
  }
  if (input.experienceMonths !== '') out.experienceMonths = Number(input.experienceMonths);
  return out;
}

function candidatesBlock(a) {
  return h('div', {},
    a.notes?.map((n) => h('p', { class: a.ambiguous ? 'notice' : 'muted' }, n)),
    table([
      { label: 'Classification', render: (c) => [c.title ?? c.classificationKey, h('div', { class: 'muted' }, `${c.classificationKey} · clause ${c.clauseKey}`)] },
      { label: 'Outcome', render: (c) => [badge(c.outcome, OUTCOME_TEXT[c.outcome]), h('div', { class: 'muted' }, c.score)] },
      { label: 'Requirements', render: (c) => h('ul', { class: 'reqs' },
        c.satisfied.map((r) => h('li', { class: 'status-ok' }, '✓ ', r.requirement)),
        c.unsatisfied.map((r) => h('li', { class: 'status-bad' }, '✗ ', r.requirement)),
        c.unknown.map((r) => h('li', { class: 'status-warn' }, '? ', r.requirement, ' (not known)'))) },
    ], a.candidates),
    a.notAssessed?.length ? h('p', { class: 'muted' }, `Not assessed (no recorded criteria): ${a.notAssessed.join(', ')}.`) : null);
}

export async function newClassificationView(q) {
  const { employmentList, instrumentList } = await lookups();
  const current = employmentList.filter((e) => !e.endDate || e.endDate >= today());
  const step2 = h('div', {});
  const pick = h('form', { class: 'grid' },
    select('Employment', 'employmentId', current.map((e) => [e.id, employmentText(e)]), { required: true, value: q.get('employmentId') ?? '' }),
    select('Award', 'instrumentId', instrumentList.map((i) => [i.id, `${i.code} ${i.title}`]), { required: true }),
    field('As at', 'asAt', { type: 'date', required: true, value: today() }),
    h('div', {}, h('button', { type: 'submit' }, 'Continue')));
  pick.addEventListener('submit', submitting(pick, async (sel) => {
    const c = await orgGet(`/classification/criteria?instrumentId=${sel.instrumentId}&asAt=${sel.asAt}`);
    step2.replaceChildren(factsStep(sel, c));
  }));
  show(
    pageHead('New classification request', h('a', { class: 'button secondary', href: link('classification') }, 'Back')),
    current.length ? section('1. Employment and award', pick) : section(null, h('p', {}, 'There is no current employment to classify. ', h('a', { href: link('workforce') }, 'Add one first'), '.')),
    step2,
  );
}

function factsStep(sel, c) {
  if (!c.criteria) {
    return section('2. Facts', unreviewedNote(c.version.reviewStatus),
      h('p', {}, `The rules for this award (${c.ruleSet.label}) record no classification criteria yet, so AwardWise cannot list candidates. Classify against the award text and keep your own record.`));
  }
  const preview = h('div', {});
  const form = h('form', { class: 'stack wide' },
    catalogueField('duties', 'Duties performed', c.criteria.duties),
    c.criteria.qualifications.length ? catalogueField('qualifications', 'Qualifications held', c.criteria.qualifications) : null,
    field('Relevant experience in months (leave blank if not known)', 'experienceMonths', { type: 'number', min: 0, max: 1200, step: 1 }),
    textarea('Note (optional; not sent to any AI provider)', 'note', { maxlength: 2000 }),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'secondary', id: 'preview' }, 'Preview candidates'), h('button', { type: 'submit' }, 'Create request')));
  form.querySelector('#preview').addEventListener('click', (e) => guarded(async () => {
    const a = await orgPost('/classification/assess', { instrumentId: sel.instrumentId, asAt: sel.asAt, facts: factsFrom(formData(form), c.criteria) });
    preview.replaceChildren(h('h3', {}, 'Candidates (nothing saved yet)'), candidatesBlock(a));
  }, e.currentTarget));
  form.addEventListener('submit', submitting(form, async (input) => {
    const r = await orgPost('/classification-requests', {
      employmentId: sel.employmentId, instrumentId: sel.instrumentId, asAt: sel.asAt, facts: factsFrom(input, c.criteria), note: input.note || null,
    });
    flashAfter('Request created. Review the candidates and decide.');
    location.hash = link(`classification/${r.id}`);
  }));
  return section('2. Facts',
    h('p', { class: 'muted' }, `Award version ${c.version.label}; rules ${c.ruleSet.label}. Facts are coded from the award's own catalogues. Anything you leave as "not known" stays unknown; it is never assumed false.`),
    unreviewedNote(c.version.reviewStatus), form, preview);
}

// ---------------------------------------------------------------- one request

export async function classificationRequestView(id) {
  const [{ request: r, decisions, aiSuggestions }, { employments, instruments }] = await Promise.all([orgGet(`/classification-requests/${id}`), lookups()]);
  const reload = () => classificationRequestView(id);
  const e = employments.get(r.employmentId);
  const inst = instruments.get(r.instrumentId);
  const canManage = state.can('classification.manage') && r.status === 'open';
  const a = r.assessment;
  const assessed = a.candidates;
  const decide = (outcome, labelText, needsKey) => inlineAction(labelText, {
    cls: outcome === 'confirmed' ? '' : 'secondary', submitLabel: labelText,
    fields: [
      needsKey ? () => select('Classification', 'classificationKey', assessed.map((c) => [c.classificationKey, `${c.title ?? c.classificationKey} (${OUTCOME_TEXT[c.outcome]})`])) : null,
      needsKey ? () => field('Effective from', 'effectiveFrom', { type: 'date', required: true, value: r.asAt }) : null,
      noteField(needsKey ? 'Reason (required if the criteria are not all met; the employee sees it)' : 'Reason (required; the employee sees it)', !needsKey, 'reason'),
    ].filter(Boolean),
    onSubmit: async (input) => {
      await orgPost(`/classification-requests/${id}/decisions`, { outcome, classificationKey: input.classificationKey, effectiveFrom: input.effectiveFrom, reason: input.reason || null });
      flash(outcome === 'confirmed' ? 'Classification confirmed.' : 'Decision recorded.');
      await reload();
    },
  });

  show(
    pageHead('Classification request', h('a', { class: 'button secondary', href: link('classification') }, 'Back')),
    section(null,
      facts([
        ['Employment', e ? h('a', { href: link(`employees/${e.employee.id}`) }, employmentText(e)) : '—'],
        ['Award', inst ? `${inst.code} ${inst.title}` : r.instrumentId], ['As at', fmtDate(r.asAt)],
        ['Rules', `${a.ruleSet.label} (award version ${a.version.label})`], ['Status', badge(r.status)],
        ['Requested', fmtTime(r.createdAt)], r.note ? ['Note', r.note] : null,
        ['Facts', factsText(r.facts)],
      ]),
      unreviewedNote(r.kbReviewStatus)),
    section('Candidates', candidatesBlock(a)),
    section('AI suggestion',
      h('p', { class: 'muted' }, 'An optional second opinion from the configured AI provider. It receives only the coded facts, the candidates and the catalogues: no names or records. A suggestion is never a decision.'),
      aiSuggestions.length ? h('ul', { class: 'items' }, aiSuggestions.map((s) => h('li', {}, h('div', {},
        h('strong', {}, `${s.label}: ${s.classificationKey}`), h('p', {}, s.rationale),
        h('div', { class: 'muted' }, `Cites clause(s) ${s.citedClauses.join(', ')} · ${s.provider}${s.model ? ` ${s.model}` : ''} · ${fmtTime(s.createdAt)}`))))) : h('p', { class: 'muted' }, 'None asked for.'),
      canManage ? h('div', { class: 'actions' }, h('button', { type: 'button', class: 'secondary', onclick: (ev) => guarded(async () => {
        await orgPost(`/classification-requests/${id}/ai-suggestions`);
        flash('Suggestion received. It is labelled and is not a decision.');
        await reload();
      }, ev.currentTarget) }, 'Ask for an AI suggestion')) : null),
    section('Decisions',
      table([
        { label: 'When', render: (d) => fmtTime(d.decidedAt) },
        { label: 'Outcome', render: (d) => badge(d.outcome) },
        { label: 'Classification', render: (d) => (d.classificationKey ? `${d.classificationKey} from ${fmtDate(d.effectiveFrom)}` : '—') },
        { label: 'Reason', render: (d) => d.reason ?? '—' },
        { label: 'By', render: (d) => (d.decidedBy === state.me.id ? 'you' : 'another member') },
      ], decisions, 'No decision yet.'),
      canManage ? h('div', { class: 'actions' },
        decide('confirmed', 'Confirm a classification', true), decide('needs_evidence', 'Ask for evidence', false), decide('rejected', 'Reject', false),
        h('button', { type: 'button', class: 'link', onclick: (ev) => guarded(async () => {
          await orgPost(`/classification-requests/${id}/withdraw`);
          flash('Request withdrawn.');
          await reload();
        }, ev.currentTarget) }, 'Withdraw request')) : null),
  );
}

function factsText(f) {
  const parts = [];
  parts.push(`duties: ${f.duties ? (f.duties.join(', ') || 'none') : 'not known'}`);
  parts.push(`qualifications: ${f.qualifications ? (f.qualifications.join(', ') || 'none') : 'not known'}`);
  parts.push(`experience: ${f.experienceMonths ?? 'not known'}${f.experienceMonths !== undefined ? ' months' : ''}`);
  return parts.join('; ');
}
