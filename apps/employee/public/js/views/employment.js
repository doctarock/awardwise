// Employers and employments: what each employer keeps about the person,
// their classification and its history, what the award entitles them to,
// progression, and the pay checks the employer shared.
import {
  badge, category, facts, field, flash, flashAfter, fmtDate, fmtTime, h, inlineAction, money, pageHead, section, show, submitting, table, today,
} from '/portal/js/ui.js';
import { clause, days, disputeForm, ENGAGEMENT, FIELD_LABELS, linkStatusText, me, mePost, period, rate, TYPE } from '../my.js';

// ------------------------------------------------------------------ employers

export async function employersView() {
  const links = await me('/employment-links');
  const reload = () => employersView();
  show(
    pageHead('Employers'),
    links.length ? null : section(null, h('p', {}, 'You are not connected to an employer yet. When an employer invites you, open the link in the email.')),
    links.map((l) => section(null,
      h('h2', {}, l.organisationName, ' ', badge(l.status)),
      h('p', { class: l.status === 'rejected' ? 'status-warn' : 'muted' }, linkStatusText(l)),
      l.organisationDeleteAfter ? h('p', { class: 'status-warn' },
        `${l.organisationName} has closed its organisation in AwardWise. Its records about you will be deleted on ${new Date(l.organisationDeleteAfter).toLocaleDateString('en-AU', { dateStyle: 'long' })}. `,
        h('a', { href: '/api/v1/me/reports/my-records.json', download: '' }, 'Download your records'), ' before then if you want to keep them.') : null,
      l.employee ? facts([
        ['Name on their record', `${l.employee.givenName} ${l.employee.familyName}`],
        l.employee.preferredName ? ['Preferred name', l.employee.preferredName] : null,
        ['Employee number', l.employee.employeeNumber], ['Contact email', l.employee.contactEmail],
      ]) : null,
      l.employments?.length ? [h('h3', {}, 'Employment'), table([
        { label: 'Position', render: (e) => h('a', { href: `#/employment/${e.id}` }, e.positionTitle ?? 'Employment') },
        { label: 'Type', render: (e) => `${TYPE[e.employmentType]}, ${ENGAGEMENT[e.engagement].toLowerCase()}` },
        { label: 'Started', render: (e) => fmtDate(e.startDate) }, { label: 'Ended', render: (e) => fmtDate(e.endDate) },
      ], l.employments)] : (l.status === 'verified' ? h('p', { class: 'muted' }, 'No employment recorded yet.') : null),
      l.status === 'verified' && !l.organisationDeleteAfter ? h('details', {}, h('summary', {}, 'Ask them to correct their record'), correctionForm(l, reload)) : null,
      ['claimed', 'verified'].includes(l.status) ? h('div', { class: 'actions' }, inlineAction(l.status === 'claimed' ? 'Withdraw claim' : 'Leave this employer', {
        submitLabel: 'Yes, confirm',
        fields: [() => h('span', { class: 'muted' }, l.status === 'verified' ? 'You will stop seeing their records of you, and they stop seeing anything you shared. Your account, qualifications, evidence and disputes stay yours.' : '')],
        onSubmit: async () => { await mePost(`/employment-links/${l.id}/leave`); flash('Done.'); await reload(); },
      })) : null)),
  );
}

function correctionForm(l, reload) {
  const form = h('form', { class: 'stack' },
    h('label', {}, 'What should change', h('select', { name: 'field' }, Object.entries(FIELD_LABELS).map(([v, t]) => h('option', { value: v }, t)))),
    field('New value (leave empty for “Something else”)', 'proposedValue', { maxlength: 300 }),
    h('label', {}, 'Why', h('textarea', { name: 'reason', required: true, maxlength: 2000, rows: 3 })),
    h('div', { class: 'actions' }, h('button', { type: 'submit' }, 'Send request')));
  form.addEventListener('submit', submitting(form, async (input) => {
    await mePost(`/employment-links/${l.id}/change-requests`, { field: input.field, proposedValue: input.proposedValue || null, reason: input.reason });
    flash('Your request was sent. The current value stays until the employer accepts it.');
    await reload();
  }));
  return form;
}

// ------------------------------------------------------------------ one employment

export async function employmentView(id, q) {
  const asAt = q.get('asAt') && /^\d{4}-\d{2}-\d{2}$/.test(q.get('asAt')) ? q.get('asAt') : today();
  const [e, entitlements, payChecks] = await Promise.all([
    me(`/employments/${id}?asAt=${asAt}`), me(`/employments/${id}/entitlements?asAt=${asAt}`), me(`/assessments?employmentId=${id}`),
  ]);
  const progression = h('div', {}, h('p', { class: 'muted' }, 'Loading…'));
  const dateForm = h('form', { class: 'filters' }, field('As at', 'asAt', { type: 'date', value: asAt, required: true }), h('button', { type: 'submit', class: 'secondary' }, 'Show'));
  dateForm.addEventListener('submit', (ev) => { ev.preventDefault(); location.hash = `#/employment/${id}?asAt=${new FormData(dateForm).get('asAt')}`; });

  show(
    pageHead(e.positionTitle ?? 'Employment', h('a', { class: 'button secondary', href: '#/employers' }, 'Employers')),
    section(null, facts([
      ['Employer', e.organisationName], ['Status', badge(e.status)],
      ['Type', `${TYPE[e.employmentType]}, ${ENGAGEMENT[e.engagement].toLowerCase()}`], ['Workplace', e.workplace],
      ['Started', fmtDate(e.startDate)], e.endDate ? ['Ended', fmtDate(e.endDate)] : null, ['Employee number', e.employee.employeeNumber],
    ]), dateForm),
    section('Classification', classificationBlock(e)),
    section('What the award says you are entitled to', entitlementsBlock(entitlements)),
    section('Moving up a level', progression),
    section('Pay checks shared with you', table([
      { label: 'Pay period', render: (a) => h('a', { href: `#/pay/${a.id}` }, period(a)) },
      { label: 'Result', render: (a) => category(a.overall) },
      { label: 'Difference', num: true, render: (a) => money(a.difference) },
      { label: '', render: (a) => (a.status === 'superseded' ? badge('superseded') : null) },
    ], payChecks, 'Your employer has not shared a pay check for this employment.')),
    e.status !== 'ended' ? section('Something wrong?', h('details', {}, h('summary', {}, 'Raise a dispute about this employment'),
      disputeForm(e.linkId, { employmentId: e.id }, async () => { flashAfter('Your dispute was sent. Your employer will answer it.'); location.hash = '#/requests'; }))) : null,
  );
  loadProgression(id, asAt, progression);
}

function classificationBlock(e) {
  const c = e.classification;
  return h('div', {},
    c ? h('p', {}, 'You are classified as ', h('strong', {}, c.classificationTitle ?? c.classificationKey), ` under ${c.award.title} (${c.award.code}), from ${fmtDate(c.effectiveFrom)}.`)
      : h('p', {}, 'Your employer has not confirmed a classification for this employment on this date.'),
    c?.reason ? h('p', { class: 'muted' }, `Their reason: ${c.reason}`) : null,
    e.classificationHistory.length ? h('details', {}, h('summary', {}, 'History of decisions'), table([
      { label: 'Decided', render: (d) => fmtTime(d.decidedAt) },
      { label: 'Outcome', render: (d) => badge(d.outcome) },
      { label: 'Classification', render: (d) => (d.outcome === 'confirmed' ? `${d.classificationTitle ?? d.classificationKey} from ${fmtDate(d.effectiveFrom)}` : '—') },
      { label: 'Reason', render: (d) => d.reason ?? '' },
    ], e.classificationHistory)) : null);
}

function entitlementsBlock(x) {
  if (!x.available) return h('p', { class: 'muted' }, x.reason);
  const provisional = x.kbReviewStatus === 'unreviewed' || x.ruleSetReviewStatus === 'unreviewed';
  return h('div', {},
    h('p', { class: 'muted' }, `From ${x.version.label} and the rules ${x.ruleSet.label}, for ${x.classification.title}, ${TYPE[x.employmentType].toLowerCase()}, on ${fmtDate(x.asAt)}.`),
    provisional ? h('p', { class: 'notice' }, 'This uses award data or rules published from the official source but not yet reviewed by AwardWise staff. Treat it as provisional.') : null,
    h('p', { class: 'muted' }, 'These are the award minimums as AwardWise reads them. An enterprise agreement or your contract may give you more, never less. This is information, not legal advice.'),
    x.ordinaryHourlyRate ? h('p', { class: 'result' }, 'Ordinary hourly rate: ', h('strong', {}, money(x.ordinaryHourlyRate.hourlyRate)),
      x.ordinaryHourlyRate.basis === 'per_week' ? h('span', { class: 'muted' }, ` (${money(x.ordinaryHourlyRate.amount)} a week ÷ ${x.ordinaryHourlyRate.divisor}, `, clause(x.ordinaryHourlyRate), ')') : h('span', { class: 'muted' }, ' (', clause(x.ordinaryHourlyRate), ')')) : null,
    h('h3', {}, 'Minimum rates'),
    table([{ label: 'Rate', render: (r) => r.name }, { label: 'Amount', render: (r) => rate(r) }, { label: 'Where', render: (r) => clause(r) }], x.minimumRates, 'None stated.'),
    x.casualLoading ? [h('h3', {}, 'Casual loading'), h('p', {}, rate(x.casualLoading), ' ', clause(x.casualLoading))] : null,
    x.penalties.length ? [h('h3', {}, 'Penalty rates'), table([
      { label: 'When', render: (p) => `${days(p.days)}${p.from === '00:00' && p.to === '24:00' ? ', all day' : `, ${p.from}–${p.to}`}` },
      { label: 'Rate', render: (p) => rate(p) },
      { label: 'Where', render: (p) => clause(p) },
    ], x.penalties)] : null,
    x.overtime.length ? [h('h3', {}, 'Overtime'), x.overtime.map((o) => h('p', {},
      `After ${o.afterDailyHours} hours in a day: `, o.tiers.map((t, i) => `${i ? ', then ' : ''}${t.firstHours ? `the first ${t.firstHours} hours at ` : ''}${t.missing ? 'a rate the data does not state' : rate(t)}`).join(''), '. ', clause(o)))] : null,
    x.minimumEngagement ? [h('h3', {}, 'Minimum engagement'), h('p', {}, `At least ${x.minimumEngagement.hours} hours each time you are called in. `, clause(x.minimumEngagement))] : null,
    x.allowances.length ? [h('h3', {}, 'Allowances'), h('p', { class: 'muted' }, 'Allowances apply only in the circumstances the award describes.'), table([
      { label: 'Allowance', render: (a) => a.name }, { label: 'Amount', render: (a) => rate(a) }, { label: 'Where', render: (a) => clause(a) },
    ], x.allowances)] : null,
    x.notModelled.length ? [h('h3', {}, 'Stated by the award but not calculated by AwardWise'), h('ul', {}, x.notModelled.map((n) => h('li', {}, `${days(n.days)}: ${n.reason} `, clause(n))))] : null,
    x.gaps.length ? [h('h3', {}, 'What the data does not say'), h('ul', {}, x.gaps.map((g) => h('li', { class: 'muted' }, g.message)))] : null);
}

async function loadProgression(id, asAt, el) {
  try {
    const p = await me(`/employments/${id}/progression?asAt=${asAt}`);
    if (!p.paths.length) return el.replaceChildren(h('p', { class: 'muted' }, 'The award rules AwardWise holds describe no progression from your classification.'));
    // Through h(): it skips empty children, where replaceChildren would print "null".
    return el.replaceChildren(h('div', {},
      p.kbReviewStatus === 'unreviewed' ? h('p', { class: 'notice' }, 'Based on award data not yet reviewed by AwardWise staff.') : null,
      ...p.paths.map((path) => h('div', { class: 'path' },
        h('p', {}, 'To ', h('strong', {}, path.toTitle), ' ', badge(path.status, PATH_STATUS[path.status] ?? path.status), path.estimatedDate ? ` — estimated ${fmtDate(path.estimatedDate)}` : '', h('span', { class: 'muted' }, ` (clause ${path.clauseKey})`)),
        path.estimate ? h('p', { class: 'muted' }, path.estimate) : null,
        table([
          { label: 'Requirement', render: (r) => [r.requirement, h('div', { class: 'muted' }, `clause ${r.clauseKey}`)] },
          { label: 'Status', render: (r) => badge(r.status) },
          { label: 'Why', render: (r) => [r.explanation, r.type === 'qualification' && r.status !== 'satisfied' ? h('div', { class: 'muted' }, 'Record the qualification with its code and share evidence of it with this employer.') : null] },
        ], path.requirements))),
      p.notes?.length ? p.notes.map((n) => h('p', { class: 'muted' }, n)) : null));
  } catch (err) {
    return el.replaceChildren(h('p', { class: 'muted' }, err.status === 422 ? err.message.replace(/^.*?: /, '') : err.message));
  }
}
const PATH_STATUS = { eligible: 'eligible', not_yet: 'not yet', unknown: 'not yet known', not_eligible: 'not eligible' };

