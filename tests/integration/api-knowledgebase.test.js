/**
 * Knowledgebase API: staff workflow (sources → documents → instruments →
 * draft versions → review → publication) and the user-facing read API.
 * All legal content here is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';

let pool;
let owner;
let api;
let storageDir;
const people = {};

const CONTENT_V1 = {
  clauses: [
    { key: '14', heading: 'Classifications', body: 'SYNTHETIC: employees are classified at Level 1 or Level 2.' },
    { key: '15', heading: 'Minimum rates', body: 'SYNTHETIC: minimum weekly rates are set out below.' },
    { key: '15.2', parentKey: '15', heading: 'Casual loading', body: 'SYNTHETIC: casual employees receive a 25% loading.' },
  ],
  definitions: [{ term: 'SYNTHETIC employee', definition: 'A made-up employee for testing.', clauseKey: '14' }],
  classifications: [
    { key: 'level-1', title: 'SYNTHETIC Level 1', levelOrdinal: 1, clauseKey: '14' },
    { key: 'level-2', title: 'SYNTHETIC Level 2', levelOrdinal: 2, clauseKey: '14' },
  ],
  payComponents: [
    { key: 'min:level-1', kind: 'minimum_rate', name: 'Level 1 weekly', classificationKey: 'level-1', rateBasis: 'per_week', amount: '1000.0000', clauseKey: '15' },
    { key: 'min:level-2', kind: 'minimum_rate', name: 'Level 2 weekly', classificationKey: 'level-2', rateBasis: 'per_week', amount: '1100.0000', clauseKey: '15' },
    { key: 'casual-loading', kind: 'loading', name: 'Casual loading', employmentTypes: ['casual'], rateBasis: 'percentage_of_rate', percentage: '25', clauseKey: '15.2' },
  ],
};

async function person(role) {
  const c = api.client();
  const user = await c.register(`kb-${role}-${Math.random().toString(36).slice(2)}@example.test`, `Synthetic ${role}`);
  if (role !== 'user') await owner.query('INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, $2)', [user.id, role]);
  return { client: c, user };
}

async function upload(client, sourceId, body, type = 'text/plain', headers = {}) {
  const res = await fetch(`${api.baseUrl}/api/v1/admin/sources/${sourceId}/documents`, {
    method: 'POST',
    headers: { cookie: client.cookie, 'x-csrf-token': client.csrf, 'content-type': type, ...headers },
    body,
  });
  return { status: res.status, body: await res.json() };
}

before(async () => {
  await resetTestDatabase();
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-kb-storage-'));
  pool = appPool();
  owner = ownerPool();
  api = await startApi(pool, { STORAGE_PATH: storageDir });
  for (const role of ['kb_editor', 'kb_publisher', 'platform_admin', 'user']) people[role] = await person(role);
});

after(async () => {
  await api.stop();
  await pool.end();
  await owner.end();
  await rm(storageDir, { recursive: true, force: true });
});

describe('staff workflow', () => {
  const s = {};

  test('the admin API is invisible to non-staff', async () => {
    const r = await people.user.client.get('/api/v1/admin/sources');
    assert.equal(r.status, 404);
    assert.equal((await people.user.client.post('/api/v1/admin/sources', { key: 'x', name: 'x', authority: 'x', kind: 'manual' })).status, 404);
  });

  test('editor registers a source and preserves documents idempotently', async () => {
    const r = await people.kb_editor.client.post('/api/v1/admin/sources', {
      key: 'synthetic-test', name: 'SYNTHETIC test source', authority: 'Nobody', kind: 'manual', isSynthetic: true, licence: 'Synthetic test data',
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    s.sourceId = r.body.data.id;

    const doc = await upload(people.kb_editor.client, s.sourceId, 'SYNTHETIC award text v1', 'text/plain', { 'x-filename': encodeURIComponent('synthetic award v1.txt'), 'x-published-on': '2024-06-01' });
    assert.equal(doc.status, 201, JSON.stringify(doc.body));
    assert.match(doc.body.data.sha256, /^[0-9a-f]{64}$/);
    assert.equal(doc.body.data.filename, 'synthetic award v1.txt');
    s.doc1 = doc.body.data.id;

    const again = await upload(people.kb_editor.client, s.sourceId, 'SYNTHETIC award text v1');
    assert.equal(again.status, 200);
    assert.equal(again.body.data.duplicate, true);
    assert.equal(again.body.data.id, s.doc1, 'same bytes → same document, never replaced');

    s.doc2 = (await upload(people.kb_editor.client, s.sourceId, 'SYNTHETIC award text v2')).body.data.id;
    assert.equal((await upload(people.kb_editor.client, s.sourceId, 'not really a pdf', 'application/pdf')).status, 400);
    assert.equal((await upload(people.kb_editor.client, s.sourceId, '<x/>', 'image/svg+xml')).status, 415);
    const listed = await people.kb_editor.client.get(`/api/v1/admin/sources/${s.sourceId}/documents`);
    assert.equal(listed.body.data.length, 2);
  });

  test('editor creates an instrument and a draft version with content', async () => {
    const inst = await people.kb_editor.client.post('/api/v1/admin/instruments', {
      instrumentType: 'modern_award', code: 'SYN000001', title: 'SYNTHETIC Test Award 2020', authority: 'Nobody', sourceId: s.sourceId, externalIds: { synthetic: 'yes' },
    });
    assert.equal(inst.status, 201, JSON.stringify(inst.body));
    s.instrumentId = inst.body.data.id;

    const v1 = await people.kb_editor.client.post(`/api/v1/admin/instruments/${s.instrumentId}/versions`, {
      versionLabel: 'SYN-2024', title: 'SYNTHETIC Test Award 2020', effectiveFrom: '2024-07-01', commencementBasis: 'first_full_pay_period_on_or_after', sourceDocumentId: s.doc1, provenance: { method: 'manual', note: 'synthetic' },
    });
    assert.equal(v1.status, 201, JSON.stringify(v1.body));
    assert.equal(v1.body.data.status, 'draft');
    s.v1 = v1.body.data.id;

    const bad = await people.kb_editor.client.request('PUT', `/api/v1/admin/versions/${s.v1}/content`, { ...CONTENT_V1, payComponents: [{ ...CONTENT_V1.payComponents[0], amount: 1000 }] });
    assert.equal(bad.status, 400);

    const put = await people.kb_editor.client.request('PUT', `/api/v1/admin/versions/${s.v1}/content`, CONTENT_V1);
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.data.content.payComponents.length, 3);
    assert.deepEqual(put.body.data.validation.errors, []);
    assert.equal(put.body.data.content.clauses[0].contentHash.length, 64);
  });

  test('editor submits; editors cannot publish; a publisher can', async () => {
    const sub = await people.kb_editor.client.post(`/api/v1/admin/versions/${s.v1}/submit`);
    assert.equal(sub.status, 200, JSON.stringify(sub.body));
    assert.equal(sub.body.data.version.status, 'in_review');
    assert.equal((await people.kb_editor.client.request('PUT', `/api/v1/admin/versions/${s.v1}/content`, CONTENT_V1)).status, 409, 'frozen under review');
    assert.equal((await people.kb_editor.client.post(`/api/v1/admin/versions/${s.v1}/publish`)).status, 403);
    const pub = await people.kb_publisher.client.post(`/api/v1/admin/versions/${s.v1}/publish`);
    assert.equal(pub.status, 200, JSON.stringify(pub.body));
    assert.equal(pub.body.data.version.status, 'published');
    assert.equal(pub.body.data.version.publishedBy, people.kb_publisher.user.id);
  });

  test('published content cannot be replaced or edited', async () => {
    const r = await people.kb_publisher.client.request('PUT', `/api/v1/admin/versions/${s.v1}/content`, CONTENT_V1);
    assert.equal(r.status, 409);
    assert.match(r.body.error.message, /only be changed while its version is a draft/);
    const m = await people.kb_publisher.client.patch(`/api/v1/admin/versions/${s.v1}`, { title: 'Rewritten' });
    assert.equal(m.status, 409);
  });

  test('a publisher cannot publish a version they submitted (four eyes)', async () => {
    const v = await people.kb_publisher.client.post(`/api/v1/admin/instruments/${s.instrumentId}/versions`, {
      versionLabel: 'SYN-own', title: 'x', effectiveFrom: '2030-01-01', sourceDocumentId: s.doc2,
    });
    await people.kb_publisher.client.request('PUT', `/api/v1/admin/versions/${v.body.data.id}/content`, CONTENT_V1);
    await people.kb_publisher.client.post(`/api/v1/admin/versions/${v.body.data.id}/submit`);
    const r = await people.kb_publisher.client.post(`/api/v1/admin/versions/${v.body.data.id}/publish`);
    assert.equal(r.status, 403);
    const w = await people.kb_publisher.client.post(`/api/v1/admin/versions/${v.body.data.id}/withdraw`, { reason: 'SYNTHETIC: test abandon' });
    assert.equal(w.status, 200);
    assert.equal(w.body.data.version.status, 'withdrawn');
  });

  test('publishing a later version supersedes the current one', async () => {
    const v2 = await people.kb_editor.client.post(`/api/v1/admin/instruments/${s.instrumentId}/versions`, {
      versionLabel: 'SYN-2025', title: 'SYNTHETIC Test Award 2020', effectiveFrom: '2025-07-01', sourceDocumentId: s.doc2, changeSummary: 'SYNTHETIC annual increase',
    });
    s.v2 = v2.body.data.id;
    const content = structuredClone(CONTENT_V1);
    content.payComponents[0].amount = '1035.0000';
    content.payComponents[1].amount = '1138.5000';
    content.clauses[1].body = 'SYNTHETIC: minimum weekly rates (varied) are set out below.';
    content.classifications.push({ key: 'level-3', title: 'SYNTHETIC Level 3', levelOrdinal: 3, clauseKey: '14' });
    const put = await people.kb_editor.client.request('PUT', `/api/v1/admin/versions/${s.v2}/content`, content);
    assert.ok(put.body.data.validation.warnings.some((w) => w.includes('level-3 has no minimum rate')));
    await people.kb_editor.client.post(`/api/v1/admin/versions/${s.v2}/submit`);
    const pub = await people.kb_publisher.client.post(`/api/v1/admin/versions/${s.v2}/publish`);
    assert.equal(pub.status, 200, JSON.stringify(pub.body));
    assert.equal(pub.body.data.supersededVersionId, s.v1);
    const versions = await people.kb_editor.client.get(`/api/v1/admin/instruments/${s.instrumentId}/versions`);
    const v1 = versions.body.data.find((v) => v.id === s.v1);
    assert.equal(v1.status, 'superseded');
    assert.equal(v1.effectiveTo, '2025-07-01');
  });

  test('a second version on the same effective date is refused', async () => {
    const v = await people.kb_editor.client.post(`/api/v1/admin/instruments/${s.instrumentId}/versions`, {
      versionLabel: 'SYN-2025-dup', title: 'x', effectiveFrom: '2025-07-01', sourceDocumentId: s.doc2,
    });
    await people.kb_editor.client.request('PUT', `/api/v1/admin/versions/${v.body.data.id}/content`, CONTENT_V1);
    await people.kb_editor.client.post(`/api/v1/admin/versions/${v.body.data.id}/submit`);
    const r = await people.kb_publisher.client.post(`/api/v1/admin/versions/${v.body.data.id}/publish`);
    assert.equal(r.status, 409);
    assert.match(r.body.error.message, /already takes effect on this date/);
  });

  test('the platform audit log records the workflow and is restricted to platform admins', async () => {
    assert.equal((await people.kb_publisher.client.get('/api/v1/admin/audit-events')).status, 403);
    const r = await people.platform_admin.client.get('/api/v1/admin/audit-events?limit=200');
    assert.equal(r.status, 200);
    const actions = new Set(r.body.data.map((e) => e.action));
    for (const a of ['kb.source.created', 'kb.document.registered', 'kb.instrument.created', 'kb.version.created', 'kb.version.content_replaced', 'kb.version.submitted', 'kb.version.published', 'kb.version.withdrawn']) {
      assert.ok(actions.has(a), a);
    }
  });

  describe('user-facing read API', () => {
    test('lists instruments with the version in effect today', async () => {
      const r = await people.user.client.get('/api/v1/instruments?q=SYN');
      assert.equal(r.status, 200);
      assert.equal(r.body.data.length, 1);
      assert.equal(r.body.data[0].currentVersion.versionLabel, 'SYN-2025');
    });

    test('as-at returns the version and content that applied on a date', async () => {
      const before = await people.user.client.get(`/api/v1/instruments/${s.instrumentId}/as-at?date=2025-06-30`);
      assert.equal(before.body.data.version.versionLabel, 'SYN-2024');
      assert.equal(before.body.data.version.commencementBasis, 'first_full_pay_period_on_or_after');
      assert.equal(before.body.data.version.content.payComponents.find((p) => p.key === 'min:level-1').amount, '1000.0000');
      const afterR = await people.user.client.get(`/api/v1/instruments/${s.instrumentId}/as-at?date=2025-07-01`);
      assert.equal(afterR.body.data.version.content.payComponents.find((p) => p.key === 'min:level-1').amount, '1035.0000');
      assert.equal((await people.user.client.get(`/api/v1/instruments/${s.instrumentId}/as-at?date=2020-01-01`)).status, 404);
      assert.equal((await people.user.client.get(`/api/v1/instruments/${s.instrumentId}/as-at?date=2025-13-01`)).status, 400);
    });

    test('users see published history but never drafts or withdrawn-before-publication versions', async () => {
      const r = await people.user.client.get(`/api/v1/instruments/${s.instrumentId}`);
      assert.deepEqual(r.body.data.versions.map((v) => v.versionLabel).sort(), ['SYN-2024', 'SYN-2025']);
    });

    test('compare shows what changed between versions', async () => {
      const r = await people.user.client.get(`/api/v1/instruments/${s.instrumentId}/compare?from=${s.v1}&to=${s.v2}`);
      assert.equal(r.status, 200);
      const d = r.body.data.diff;
      assert.deepEqual(d.summary.payComponents, { added: 0, removed: 0, changed: 2, unchanged: 1 });
      assert.deepEqual(d.payComponents.changed.find((c) => c.key === 'min:level-1@').changes.amount, { from: '1000.0000', to: '1035.0000' });
      assert.deepEqual(d.classifications.added.map((a) => a.key), ['level-3']);
      assert.equal(d.summary.clauses.changed, 1);
    });

    test('original source documents are served safely', async () => {
      const res = await fetch(`${api.baseUrl}/api/v1/source-documents/${s.doc1}/content`, { headers: { cookie: people.user.client.cookie } });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'SYNTHETIC award text v1');
      assert.equal(res.headers.get('content-type'), 'text/plain');
      assert.match(res.headers.get('content-security-policy'), /^sandbox;/);
      assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.match(res.headers.get('content-disposition'), /^inline; filename="synthetic_award_v1.txt"$/);
      const anon = await fetch(`${api.baseUrl}/api/v1/source-documents/${s.doc1}/content`);
      assert.equal(anon.status, 401);
    });
  });
});

describe('synthetic data guard (production setting)', () => {
  let strict;
  before(async () => {
    strict = await startApi(pool, { STORAGE_PATH: storageDir, KB_ALLOW_SYNTHETIC: 'false' });
  });
  after(() => strict.stop());

  test('synthetic instruments are hidden from users and cannot be created or published', async () => {
    const user = strict.client();
    await user.post('/api/v1/identity/login', { email: people.user.user.email, password: 'synthetic-password-123' });
    assert.deepEqual((await user.get('/api/v1/instruments')).body.data, []);

    const editor = strict.client();
    await editor.post('/api/v1/identity/login', { email: people.kb_editor.user.email, password: 'synthetic-password-123' });
    const src = await editor.post('/api/v1/admin/sources', { key: 'synthetic-2', name: 'x', authority: 'x', kind: 'manual', isSynthetic: true });
    assert.equal(src.status, 400);

    const instruments = (await editor.get('/api/v1/admin/instruments')).body.data;
    const instrumentId = instruments[0].id;
    const docs = (await editor.get(`/api/v1/admin/sources/${instruments[0].sourceId}/documents`)).body.data;
    const v = await editor.post(`/api/v1/admin/instruments/${instrumentId}/versions`, { versionLabel: 'SYN-strict', title: 'x', effectiveFrom: '2031-01-01', sourceDocumentId: docs[0].id });
    await editor.request('PUT', `/api/v1/admin/versions/${v.body.data.id}/content`, CONTENT_V1);
    const sub = await editor.post(`/api/v1/admin/versions/${v.body.data.id}/submit`);
    assert.equal(sub.status, 409);
    assert.ok(sub.body.error.details.errors.some((e) => e.includes('synthetic')));
  });
});
