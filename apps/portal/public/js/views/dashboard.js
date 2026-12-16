// Dashboard: what needs attention, in counts the member's role can open.
import { h, link, money, orgGet, section, show, state, CATEGORY } from '../ui.js';

const tile = (n, text, href, tone = '') => h('a', { class: `tile ${tone}`, href }, h('span', { class: 'n' }, String(n)), h('span', { class: 't' }, text));

export async function dashboardView() {
  const d = await orgGet('/dashboard');
  const org = state.org;
  const attention = [];
  const w = d.workforce;
  const k = d.classification;
  const c = d.compliance;
  const r = d.remediation;
  if (w?.claimsToDecide) attention.push([`${w.claimsToDecide} account claim(s) to verify`, link('people')]);
  if (w?.openChangeRequests) attention.push([`${w.openChangeRequests} correction request(s) from employees`, link('people')]);
  if (w?.openDisputes) attention.push([`${w.openDisputes} dispute(s) from employees to answer`, link('people')]);
  if (k?.currentEmploymentsWithoutClassification) attention.push([`${k.currentEmploymentsWithoutClassification} current employment(s) without a confirmed classification`, link('workforce?unclassified=1')]);
  if (k?.openRequests) attention.push([`${k.openRequests} classification request(s) to decide`, link('classification?status=open')]);
  if (c?.byCategory.confirmed_discrepancy) attention.push([`${c.byCategory.confirmed_discrepancy} assessment(s) with a discrepancy`, link('compliance?overall=confirmed_discrepancy')]);
  if (c?.byCategory.potential_discrepancy) attention.push([`${c.byCategory.potential_discrepancy} assessment(s) with a possible discrepancy`, link('compliance?overall=potential_discrepancy')]);
  if (c?.byCategory.unresolved_interpretation) attention.push([`${c.byCategory.unresolved_interpretation} assessment(s) needing interpretation`, link('compliance?overall=unresolved_interpretation')]);
  if (c?.byCategory.missing_information) attention.push([`${c.byCategory.missing_information} assessment(s) missing information`, link('compliance?overall=missing_information')]);
  if (r && r.open.count + r.in_progress.count) attention.push([`${r.open.count + r.in_progress.count} remediation(s) not yet closed`, link('remediation')]);
  const p = d.payroll;
  if (p?.unmappedPayCodes) attention.push([`${p.unmappedPayCodes} payroll pay code(s) to map before pay runs can be assessed`, link('payroll')]);
  if (p?.unmatchedEmployees) attention.push([`${p.unmatchedEmployees} employee(s) in payroll files to match to an employment`, link('payroll')]);

  show(
    h('h1', {}, org.tradingName ?? org.legalName),
    section('Needs attention',
      attention.length
        ? h('ul', { class: 'attention' }, attention.map(([t, href]) => h('li', {}, h('a', { href }, t))))
        : h('p', { class: 'status-ok' }, 'Nothing needs attention right now.')),
    w ? section('Workforce', h('div', { class: 'tiles' },
      tile(w.activeEmployees, 'active employees', link('workforce')),
      tile(w.currentEmployments, 'current employments', link('workforce')),
      tile(w.connectedAccounts, 'connected AwardWise accounts', link('people')),
      tile(w.pendingInvitations, 'invitations waiting', link('people')))) : null,
    k ? section('Classification', h('div', { class: 'tiles' },
      tile(k.currentEmploymentsWithoutClassification, 'current employments without a classification', link('workforce?unclassified=1'), k.currentEmploymentsWithoutClassification ? 'warn' : ''),
      tile(k.openRequests, 'open requests', link('classification?status=open'), k.openRequests ? 'warn' : ''))) : null,
    c ? section('Compliance',
      h('p', { class: 'muted' }, `${c.currentAssessments} current assessment(s) of pay periods.`),
      h('div', { class: 'tiles' }, Object.entries(c.byCategory).map(([cat, n]) => tile(n, CATEGORY[cat], link(`compliance?overall=${cat}`),
        n && ['confirmed_discrepancy', 'potential_discrepancy'].includes(cat) ? 'bad' : n && cat !== 'no_discrepancy' ? 'warn' : ''))),
      c.onUnreviewedAwardData ? h('p', { class: 'notice' }, `${c.onUnreviewedAwardData} current assessment(s) use award data not yet reviewed by AwardWise staff. Their results are provisional.`) : null,
      c.reassessedLast30Days ? h('p', { class: 'muted' }, `${c.reassessedLast30Days} assessment(s) were superseded by a reassessment in the last 30 days, after the award rules changed.`) : null) : null,
    r ? section('Remediation', h('div', { class: 'tiles' },
      tile(r.open.count, `open (${money(r.open.amount)})`, link('remediation?status=open'), r.open.count ? 'warn' : ''),
      tile(r.in_progress.count, `in progress (${money(r.in_progress.amount)})`, link('remediation?status=in_progress')),
      tile(r.resolved.count, `resolved (${money(r.resolved.amount)})`, link('remediation?status=resolved')),
      tile(r.dismissed.count, 'dismissed', link('remediation?status=dismissed')))) : null,
  );
}
