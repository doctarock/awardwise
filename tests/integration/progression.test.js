/**
 * Progression (Milestone 010) end to end: rule data with paths and
 * requirements citing clauses; eligibility per path; the employee shares a
 * coded qualification; the employer reviews it and a competency; estimated
 * dates appear only when determinable. All data is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { withTransaction } from '#platform/db.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';

const fx = JSON.parse(await readFile(new URL('../fixtures/classification/synthetic-criteria.json', import.meta.url), 'utf8'));
const A = '/api/v1/admin';
let pool;
let owner;
let api;
let storageDir;
let orgId;
let employmentId;
let linkId;
const people = {};
const O = () => `/api/v1/organisations/${orgId}`;
const P = () => `${O()}/employments/${employmentId}/progression`;

// The same SYNTHETIC structure as the unit tests (repeated here so this file stands alone).
const progression = {
  paths: [
    { id: 'l1-to-l2', from: 'level-1', to: 'level-2', clauseKey: '14.2', requirements: [
      { id: 'twelve-months', type: 'service_at_level', minMonths: 12, clauseKey: '14.2' },
      { id: 'certificate', type: 'qualification', anyOf: ['cert-ii', 'cert-iii'], clauseKey: '14.2' }] },
    { id: 'l1-to-l4', from: 'level-1', to: 'level-4', clauseKey: '15', requirements: [
      { id: 'leads-team', type: 'competency', description: 'SYNTHETIC: leads a production team safely', clauseKey: '15' }] },
  ],
};

async function person(label, staffRole) {
  const client = api.client();
  const email = `${label}-${randomUUID().slice(0, 8)}@example.test`;
  const user = await client.register(email, `Synthetic ${label}`);
  await owner.query('UPDATE identity.users SET email_verified_at = now() WHERE id = $1', [user.id]);
  if (staffRole) await owner.query('INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, $2)', [user.id, staffRole]);
  return { client, user, email };
}

before(async () => {
  await resetTestDatabase();
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-progression-'));
  pool = appPool(6);
  owner = ownerPool();
  api = await startApi(pool, { STORAGE_PATH: storageDir, KB_ALLOW_SYNTHETIC: 'true', EVIDENCE_MAX_BYTES: '65536' });
  people.editor = await person('editor', 'kb_editor');
  people.publisher = await person('publisher', 'kb_publisher');
  for (const label of ['owner', 'payroll', 'employee']) people[label] = await person(label);

  const ed = people.editor.client;
  const sourceId = (await ed.post(`${A}/sources`, { key: 'synthetic-progression', name: 'SYNTHETIC', authority: 'Nobody', kind: 'manual', isSynthetic: true })).body.data.id;
  const doc = await fetch(`${api.baseUrl}${A}/sources/${sourceId}/documents`, { method: 'POST', headers: { cookie: ed.cookie, 'x-csrf-token': ed.csrf, 'content-type': 'text/plain' }, body: 'SYNTHETIC' });
  const documentId = (await doc.json()).data.id;
  const instrumentId = (await ed.post(`${A}/instruments`, { instrumentType: 'modern_award', code: 'SYN000999', title: 'SYNTHETIC Widget Award', authority: 'Nobody', sourceId })).body.data.id;
  const v = (await ed.post(`${A}/instruments/${instrumentId}/versions`, { versionLabel: 'SYNTHETIC 2026', title: 'SYNTHETIC', effectiveFrom: '2026-01-01', sourceDocumentId: documentId })).body.data;
  assert.equal((await ed.request('PUT', `${A}/versions/${v.id}/content`, {
    clauses: fx.content.clauses.map((c) => ({ key: c.clause_key, heading: `SYNTHETIC ${c.clause_key}`, textStatus: 'not_captured' })),
    classifications: fx.content.classifications.map((c) => ({ key: c.classification_key, title: c.title, levelOrdinal: c.level_ordinal, clauseKey: '14' })),
    payComponents: fx.content.classifications.map((c, i) => ({ key: `min:${c.classification_key}`, kind: 'minimum_rate', name: c.title, classificationKey: c.classification_key, rateBasis: 'per_week', amount: `${900 + 50 * i}.0000`, clauseKey: '15' })),
  })).status, 200);
  await ed.post(`${A}/versions/${v.id}/submit`);
  assert.equal((await people.publisher.client.post(`${A}/versions/${v.id}/publish`)).status, 200);
  const definition = { format: 'awardwise.rules/1', weekStartsOn: 'mon', ordinaryRate: { basis: 'per_hour' }, lineRounding: { places: 2, mode: 'half_up' }, classification: fx.classification, progression };
  const rs = await ed.post(`${A}/instruments/${instrumentId}/rule-sets`, { versionLabel: 'SYNTHETIC rules', effectiveFrom: '2026-01-01', definition });
  assert.equal(rs.status, 201, JSON.stringify(rs.body));
  await ed.post(`${A}/rule-sets/${rs.body.data.id}/submit`);
  assert.equal((await people.publisher.client.post(`${A}/rule-sets/${rs.body.data.id}/publish`)).status, 200);

  orgId = (await people.owner.client.post('/api/v1/organisations', { legalName: 'SYNTHETIC Widgets Pty Ltd' })).body.data.id;
  assert.equal((await people.owner.client.post(`${O()}/members`, { email: people.payroll.email, role: 'payroll_officer' })).status, 201);
  const own = people.owner.client;
  const employeeId = (await own.post(`${O()}/employees`, { givenName: 'Synthetic', familyName: 'Packer' })).body.data.id;
  employmentId = (await own.post(`${O()}/employees/${employeeId}/employments`, { employmentType: 'full_time', startDate: '2025-01-15' })).body.data.id;
  linkId = await withTransaction(owner, async (c) => {
    const inv = (await c.query("INSERT INTO workforce.invitations (organisation_id, employee_record_id, email, created_by, expires_at, accepted_at, accepted_by) VALUES ($1, $2, $3, $4, now() + interval '1 day', now(), $5) RETURNING id",
      [orgId, employeeId, people.employee.email, people.owner.user.id, people.employee.user.id])).rows[0].id;
    return (await c.query("INSERT INTO workforce.employment_links (organisation_id, employee_record_id, user_id, invitation_id, status, decided_at, decided_by) VALUES ($1, $2, $3, $4, 'verified', now(), $5) RETURNING id",
      [orgId, employeeId, people.employee.user.id, inv, people.owner.user.id])).rows[0].id;
  }, { settings: { 'app.user_id': people.owner.user.id } });
  const req = (await own.post(`${O()}/classification-requests`, { employmentId, instrumentId, asAt: '2026-01-01', facts: { duties: ['pack'] } })).body.data;
  assert.equal((await own.post(`${O()}/classification-requests/${req.id}/decisions`, { outcome: 'confirmed', classificationKey: 'level-1', effectiveFrom: '2026-01-01' })).status, 201);
});

after(async () => {
  await api.stop();
  await pool.end();
  await owner.end();
  await rm(storageDir, { recursive: true, force: true });
});

const pathOf = (data, id) => data.paths.find((p) => p.pathId === id);

describe('progression for an employment', () => {
  const s = {};

  test('each path out of the current classification, every requirement citing its clause; unknowns give no date', async () => {
    const r = await people.payroll.client.get(`${P()}?asAt=2026-06-01`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.data.current, { classificationKey: 'level-1', title: 'SYNTHETIC Level 1', since: '2026-01-01' });
    const l2 = pathOf(r.body.data, 'l1-to-l2');
    assert.deepEqual([l2.status, l2.estimatedDate], ['unknown', null]);
    assert.ok(r.body.data.paths.every((p) => p.clauseKey && p.requirements.every((q) => q.clauseKey)));
  });

  test('the employee shares a coded qualification; the employer accepts it; the date becomes determinable', async () => {
    const emp = people.employee.client;
    const q = (await emp.post('/api/v1/me/qualifications', { title: 'SYNTHETIC Certificate II', qualificationCode: 'cert-ii' })).body.data;
    const up = await fetch(`${api.baseUrl}/api/v1/me/evidence?description=${encodeURIComponent('SYNTHETIC certificate')}&qualificationId=${q.id}`,
      { method: 'POST', headers: { cookie: emp.cookie, 'x-csrf-token': emp.csrf, 'content-type': 'text/plain', 'x-filename': 'cert.txt' }, body: 'SYNTHETIC certificate text' });
    assert.equal(up.status, 201, await up.clone().text());
    const evidenceId = (await up.json()).data.id;
    const share = await emp.post(`/api/v1/me/evidence/${evidenceId}/shares`, { linkId });
    assert.equal(share.status, 201, JSON.stringify(share.body));
    s.shareId = share.body.data.id;

    const waiting = pathOf((await people.payroll.client.get(`${P()}?asAt=2026-06-01`)).body.data, 'l1-to-l2');
    const cert = waiting.requirements.find((x) => x.id === 'certificate');
    assert.equal(cert.status, 'unknown');
    assert.match(cert.explanation, /awaiting the employer's review/);
    assert.deepEqual(cert.evidence.map((e) => e.shareId), [s.shareId]);

    assert.equal((await people.payroll.client.post(`${P()}/reviews`, { asAt: '2026-06-01', pathId: 'l1-to-l2', requirementId: 'certificate', outcome: 'accepted', evidenceShareId: s.shareId })).status, 403, 'payroll reads but does not review');
    const accepted = await people.owner.client.post(`${P()}/reviews`, { asAt: '2026-06-01', pathId: 'l1-to-l2', requirementId: 'certificate', outcome: 'accepted', evidenceShareId: s.shareId });
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    assert.equal(accepted.body.data.reviewedBy, people.owner.user.id);

    const l2 = pathOf((await people.payroll.client.get(`${P()}?asAt=2026-06-01`)).body.data, 'l1-to-l2');
    assert.deepEqual([l2.status, l2.estimatedDate], ['not_yet', '2027-01-01']);
    const later = pathOf((await people.payroll.client.get(`${P()}?asAt=2027-01-01`)).body.data, 'l1-to-l2');
    assert.equal(later.status, 'eligible');
  });

  test('a competency is never assumed; it is reviewed, and the latest review counts', async () => {
    const own = people.owner.client;
    assert.equal(pathOf((await own.get(`${P()}?asAt=2026-06-01`)).body.data, 'l1-to-l4').status, 'unknown');
    assert.equal((await own.post(`${P()}/reviews`, { asAt: '2026-06-01', pathId: 'l1-to-l4', requirementId: 'leads-team', outcome: 'rejected' })).status, 400, 'a rejection needs a note');
    await own.post(`${P()}/reviews`, { asAt: '2026-06-01', pathId: 'l1-to-l4', requirementId: 'leads-team', outcome: 'rejected', note: 'SYNTHETIC: not yet' });
    assert.equal(pathOf((await own.get(`${P()}?asAt=2026-06-01`)).body.data, 'l1-to-l4').status, 'not_eligible');
    await own.post(`${P()}/reviews`, { asAt: '2026-06-01', pathId: 'l1-to-l4', requirementId: 'leads-team', outcome: 'accepted' });
    const p = pathOf((await own.get(`${P()}?asAt=2026-06-01`)).body.data, 'l1-to-l4');
    assert.deepEqual([p.status, p.estimatedDate], ['eligible', null]);
    const audit = (await owner.query("SELECT count(*)::int AS n FROM audit.events WHERE action = 'progression.review.recorded'")).rows[0].n;
    assert.equal(audit, 3);
  });

  test('time requirements cannot be "reviewed"; unknown requirements and others\' evidence are refused', async () => {
    const own = people.owner.client;
    assert.equal((await own.post(`${P()}/reviews`, { asAt: '2026-06-01', pathId: 'l1-to-l2', requirementId: 'twelve-months', outcome: 'accepted' })).status, 400);
    assert.equal((await own.post(`${P()}/reviews`, { asAt: '2026-06-01', pathId: 'l1-to-l2', requirementId: 'invented', outcome: 'accepted' })).status, 400);
    const revoked = await people.employee.client.post(`/api/v1/me/evidence-shares/${s.shareId}/revoke`);
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    const r = await own.post(`${P()}/reviews`, { asAt: '2026-06-01', pathId: 'l1-to-l2', requirementId: 'certificate', outcome: 'accepted', evidenceShareId: s.shareId });
    assert.equal(r.status, 400, `a withdrawn share cannot support a review: ${JSON.stringify(r.body)}`);
    // And once withdrawn, the evidence no longer appears for the requirement.
    const cert = pathOf((await own.get(`${P()}?asAt=2026-06-01`)).body.data, 'l1-to-l2').requirements.find((x) => x.id === 'certificate');
    assert.deepEqual(cert.evidence.filter((e) => e.kind === 'shared_qualification'), []);
  });

  test('without a confirmed classification, progression is refused with a reason', async () => {
    const r = await people.owner.client.get(`${P()}?asAt=2025-06-01`);
    assert.deepEqual([r.status, r.body.error.details.reason], [422, 'classification_missing']);
  });
});
