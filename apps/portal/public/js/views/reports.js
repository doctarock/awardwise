// Reports: CSV exports. Each download is an audited export of personal information.
import { h, orgBase, pageHead, section, show, state, today } from '../ui.js';

export async function reportsView() {
  const report = (title, text, path, perm) => (state.can(perm)
    ? h('li', {}, h('div', {}, h('strong', {}, title), h('p', { class: 'muted' }, text)), h('a', { class: 'button secondary', href: `${orgBase()}${path}` }, 'Download CSV'))
    : null);
  show(
    pageHead('Reports'),
    section(null,
      h('p', { class: 'muted' }, 'Reports download as CSV for a spreadsheet. Each download is recorded in the organisation audit log, because it takes employee information out of AwardWise. Text that a spreadsheet could run as a formula is prefixed with an apostrophe.'),
      h('ul', { class: 'items' },
        report('Workforce', `Every employment with its employee, workplace, confirmed classification and latest assessment, as at ${today()}.`, '/reports/workforce.csv', 'employees.read'),
        report('Assessments (current)', 'Current assessments: period, result, calculated minimum, paid, difference, award data review status and remediation.', '/reports/assessments.csv', 'compliance.read'),
        report('Assessments (with history)', 'The same, including assessments superseded by a reassessment.', '/reports/assessments.csv?status=all', 'compliance.read'),
        report('Remediation', 'Every remediation with its finding, amount, status and notes.', '/reports/remediations.csv', 'compliance.read'))),
  );
}
