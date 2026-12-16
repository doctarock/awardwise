// Downloads of the person's own records. Each download is recorded in their audit trail.
import { h, pageHead, section, show } from '/portal/js/ui.js';

const REPORTS = [
  ['my-records.json', 'All my records (JSON)', 'Your account, each employer\'s record of you and your employments, classifications and the pay checks they shared, your corrections and disputes, and your qualifications and evidence (file details; open the files from the evidence page). Use it to keep a copy or to take it elsewhere.'],
  ['employments.csv', 'My employments (CSV)', 'One row per employment: employer, position, type, dates, workplace, and the award and classification in force today.'],
  ['pay-checks.csv', 'My pay checks (CSV)', 'One row per pay check shared with you: period, result, the minimum, what was paid and the difference.'],
];

export function reportsView() {
  show(
    pageHead('Downloads'),
    section(null,
      h('p', { class: 'muted' }, 'Your records, to keep or take with you. CSV files open in a spreadsheet. A download contains personal information: store it somewhere safe.'),
      h('ul', { class: 'items' }, REPORTS.map(([file, title, text]) => h('li', {},
        h('div', {}, h('strong', {}, title), h('p', { class: 'muted' }, text)),
        h('div', {}, h('a', { class: 'button secondary', href: `/api/v1/me/reports/${file}`, download: '' }, 'Download')))))),
  );
}
