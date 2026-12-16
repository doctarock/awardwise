// Home: the person's employments and what needs their attention.
import { category, fmtDate, h, money, section, show, state, today } from '/portal/js/ui.js';
import { me, period, TYPE } from '../my.js';

const tile = (n, text, href, tone = '') => h('a', { class: `tile ${tone}`, href }, h('span', { class: 'n' }, String(n)), h('span', { class: 't' }, text));

export async function homeView() {
  const d = await me(`/dashboard?asAt=${today()}`);
  const attention = [];
  for (const x of d.classificationEvidenceRequested) attention.push([`${x.organisationName} asked for more information about your classification: ${x.reason}`, `#/employment/${x.employmentId}`]);
  if (d.sharedAssessments.withDiscrepancy) attention.push([`${d.sharedAssessments.withDiscrepancy} shared pay check(s) show a discrepancy or a possible one`, '#/pay']);
  if (d.links.claimed) attention.push([`${d.links.claimed} employer(s) still to confirm your claim`, '#/employers']);

  show(
    h('h1', {}, `Hello, ${state.me.displayName}`),
    d.links.verified === 0 && d.links.claimed === 0
      ? section(null, h('p', {}, 'You are not connected to an employer yet.'),
        h('p', { class: 'muted' }, 'When an employer that uses AwardWise invites you, open the link in their email and accept it. Once they confirm it is you, your employment, classification and entitlements appear here.'))
      : null,
    attention.length ? section('Needs your attention', h('ul', { class: 'attention' }, attention.map(([t, href]) => h('li', {}, h('a', { href }, t))))) : null,
    d.employments.length ? section('Where you work', h('ul', { class: 'items' }, d.employments.map((e) => h('li', {},
      h('div', {}, h('a', { href: `#/employment/${e.id}` }, h('strong', {}, e.organisationName)),
        h('div', { class: 'muted' }, [e.positionTitle, TYPE[e.employmentType], e.workplace].filter(Boolean).join(' · '), ` · since ${fmtDate(e.startDate)}`)),
      h('div', {}, e.classification
        ? [h('div', {}, e.classification.classificationTitle ?? e.classification.classificationKey), h('div', { class: 'muted' }, e.classification.award.code)]
        : h('span', { class: 'muted' }, 'Not yet classified'))))))
      : null,
    section('At a glance', h('div', { class: 'tiles' },
      tile(d.employments.length, 'current employments', '#/employers'),
      tile(d.sharedAssessments.current, 'pay checks shared with you', '#/pay', d.sharedAssessments.withDiscrepancy ? 'bad' : ''),
      tile(d.openRequests.disputes + d.openRequests.corrections, 'open requests and disputes', '#/requests', d.openRequests.disputes ? 'warn' : ''),
      tile(d.records.qualifications, 'qualifications recorded', '#/records'),
      tile(d.records.shares, 'items of evidence shared', '#/records'))),
    d.sharedAssessments.latest.length ? section('Latest pay checks', h('ul', { class: 'items' }, d.sharedAssessments.latest.map((a) => h('li', {},
      h('div', {}, h('a', { href: `#/pay/${a.id}` }, period(a)), h('div', { class: 'muted' }, a.organisationName)),
      h('div', {}, category(a.overall), a.difference && Number(a.difference) < 0 ? h('div', { class: 'muted' }, `${money(-Number(a.difference))} below the minimum`) : null))))) : null,
  );
}
