// The person's own qualifications and evidence (ADR-0014). They belong to the
// person, not to an employer, and are shared only when the person chooses.
import { api, field, flash, fmtDate, fmtTime, guarded, h, inlineAction, pageHead, section, show, state, submitting, table } from '/portal/js/ui.js';
import { me, mePost } from '../my.js';

export async function recordsView() {
  const [quals, evidence, links] = await Promise.all([me('/qualifications'), me('/evidence'), me('/employment-links')]);
  const verified = links.filter((l) => l.status === 'verified');
  const reload = () => recordsView();
  const qualTitle = (id) => quals.find((q) => q.id === id)?.title ?? null;

  const qForm = h('form', { class: 'grid' },
    field('Title', 'title', { required: true, maxlength: 200 }), field('Issued by', 'issuer', { maxlength: 200 }),
    field('National code (if any, e.g. MSM20216)', 'qualificationCode', { maxlength: 50 }), field('AQF level (1–10, if known)', 'aqfLevel', { type: 'number', min: 1, max: 10 }),
    field('Awarded', 'awardedOn', { type: 'date' }), field('Expires', 'expiresOn', { type: 'date' }),
    h('div', {}, h('button', { type: 'submit' }, 'Add qualification')));
  qForm.addEventListener('submit', submitting(qForm, async (input) => {
    const body = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== ''));
    if (body.aqfLevel) body.aqfLevel = Number(body.aqfLevel);
    await mePost('/qualifications', body);
    flash('Qualification added.');
    await reload();
  }));

  const fileInput = h('input', { type: 'file', name: 'file', required: true, accept: 'application/pdf,image/png,image/jpeg,text/plain' });
  const eForm = h('form', { class: 'grid' },
    field('Description', 'description', { required: true, maxlength: 500 }),
    h('label', {}, 'For qualification (optional)', h('select', { name: 'qualificationId' }, h('option', { value: '' }, '—'), quals.map((q) => h('option', { value: q.id }, q.title)))),
    h('label', {}, 'File (PDF, PNG, JPEG or text)', fileInput),
    h('div', {}, h('button', { type: 'submit' }, 'Upload')));
  eForm.addEventListener('submit', submitting(eForm, async (input) => {
    const file = fileInput.files[0];
    if (!file) throw new Error('Choose a file.');
    const params = new URLSearchParams({ description: input.description });
    if (input.qualificationId) params.set('qualificationId', input.qualificationId);
    const res = await fetch(`/api/v1/me/evidence?${params}`, {
      method: 'POST', credentials: 'same-origin', body: file,
      headers: { accept: 'application/json', 'x-csrf-token': state.csrf, 'content-type': file.type || 'application/octet-stream', 'x-filename': encodeURIComponent(file.name) },
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new Error(res.status === 413 ? 'The file is too large.' : json?.error?.message ?? `Upload failed (${res.status})`);
    flash('Evidence uploaded. Nobody else can see it unless you share it.');
    await reload();
  }));

  const evidenceRows = evidence.map((ev) => {
    const active = ev.shares.filter((s) => !s.revokedAt);
    const shareControl = verified.length ? inlineAction('Share…', {
      submitLabel: 'Share',
      fields: [() => h('label', {}, 'With', h('select', { name: 'linkId' }, verified.map((l) => h('option', { value: l.id }, l.organisationName))))],
      onSubmit: async ({ linkId }) => { await mePost(`/evidence/${ev.id}/shares`, { linkId }); flash('Shared.'); await reload(); },
    }) : null;
    return h('li', {},
      h('div', {}, h('strong', {}, ev.description), qualTitle(ev.qualificationId) ? h('span', { class: 'muted' }, ` · ${qualTitle(ev.qualificationId)}`) : null,
        h('div', { class: 'muted' }, `${ev.filename ?? 'file'} · ${(ev.byteSize / 1024).toFixed(1)} KB · uploaded ${fmtTime(ev.uploadedAt)}`),
        active.length
          ? h('div', {}, 'Shared with: ', active.map((s) => h('span', { class: 'share' }, s.organisationName, s.effective ? '' : ' (not in effect)', ' ',
            h('button', { type: 'button', class: 'link', onclick: (e) => guarded(async () => { await mePost(`/evidence-shares/${s.id}/revoke`); await reload(); }, e.currentTarget) }, 'stop sharing'))))
          : h('div', { class: 'muted' }, 'Not shared.')),
      h('div', { class: 'actions' },
        h('a', { href: `/api/v1/me/evidence/${ev.id}/content`, target: '_blank', rel: 'noopener' }, 'Open'), shareControl,
        inlineAction('Archive', { submitLabel: 'Yes, archive', fields: [() => h('span', { class: 'muted' }, 'It will stop being shared.')],
          onSubmit: async () => { await mePost(`/evidence/${ev.id}/archive`); await reload(); } })));
  });

  show(
    pageHead('Qualifications & evidence'),
    h('p', { class: 'muted' }, 'These belong to you, not to an employer. They stay with you when you change jobs. AwardWise does not check them; an employer may, when you share evidence with them.'),
    section('Qualifications', table([
      { label: 'Title', render: (q) => [q.title, q.qualificationCode ? h('div', { class: 'muted mono' }, q.qualificationCode) : null] },
      { label: 'Issued by', render: (q) => q.issuer ?? '—' }, { label: 'AQF', render: (q) => q.aqfLevel ?? '—' },
      { label: 'Awarded', render: (q) => fmtDate(q.awardedOn) }, { label: 'Expires', render: (q) => fmtDate(q.expiresOn) },
      { label: '', render: (q) => h('button', { type: 'button', class: 'link', onclick: (e) => guarded(async () => { await api('POST', `/api/v1/me/qualifications/${q.id}/archive`); await reload(); }, e.currentTarget) }, 'Archive') },
    ], quals, 'No qualifications yet.'),
    h('p', { class: 'muted' }, 'Progression to a higher level can depend on a qualification. Record its national code exactly as issued, and share evidence of it with your employer.'),
    h('details', {}, h('summary', {}, 'Add a qualification'), qForm)),
    section('Evidence',
      verified.length ? null : h('p', { class: 'muted' }, 'You can share evidence once an employer has confirmed your link.'),
      evidence.length ? h('ul', { class: 'items' }, evidenceRows) : h('p', { class: 'muted' }, 'No evidence yet.'),
      h('details', {}, h('summary', {}, 'Upload evidence'), eForm)),
  );
}
