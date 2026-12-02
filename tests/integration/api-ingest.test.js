/**
 * Ingestion admin API: feed management, manual checks, runs and the change
 * review queue. The worker part runs in-process against a local fixture
 * server. All content is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLogger } from '#platform/logger.js';
import { createFilesystemStorage } from '#platform/storage.js';
import { createWorker } from '#platform/worker-runtime.js';
import { buildRegistry, defaultModules } from '../../apps/worker/src/registry.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';
import { startFixtureServer } from '../helpers/fixture-server.js';

let pool;
let owner;
let api;
let server;
let storageDir;
let worker;
const people = {};
const A = '/api/v1/admin/ingest';

async function person(role) {
  const c = api.client();
  const user = await c.register(`ingest-${role}-${Math.random().toString(36).slice(2)}@example.test`, `Synthetic ${role}`);
  if (role !== 'user') await owner.query('INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, $2)', [user.id, role]);
  return { client: c, user };
}

async function runWorker() {
  await owner.query("UPDATE platform.jobs SET run_at = now() WHERE status = 'pending'");
  await worker.tick();
  await worker.drain();
}

let sourceId;
let unreviewedSourceId;

before(async () => {
  await resetTestDatabase();
  pool = appPool();
  owner = ownerPool();
  server = await startFixtureServer();
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-api-ingest-'));
  api = await startApi(pool, {
    STORAGE_PATH: storageDir, INGEST_ALLOWED_HOSTS: `${server.host},www.example.gov.au`, INGEST_ALLOW_INSECURE_HTTP: 'true',
  });
  const { handlers, subscriptions, periodicTasks } = buildRegistry(
    defaultModules({ config: api.config, storage: createFilesystemStorage(storageDir), version: 'test' }),
  );
  worker = createWorker({ pool, logger: createLogger({ level: 'silent' }), handlers, subscriptions, periodicTasks, workerId: 'api-ingest', concurrency: 1 });
  for (const role of ['kb_editor', 'kb_publisher', 'user']) people[role] = await person(role);

  const pub = people.kb_publisher.client;
  const s1 = await pub.post('/api/v1/admin/sources', {
    key: 'synthetic-ingest', name: 'SYNTHETIC ingest source', authority: 'Nobody', kind: 'website', isSynthetic: true, termsReviewedOn: '2026-11-24',
  });
  sourceId = s1.body.data.id;
  const s2 = await pub.post('/api/v1/admin/sources', { key: 'synthetic-unreviewed', name: 'SYNTHETIC unreviewed', authority: 'Nobody', kind: 'website', isSynthetic: true });
  unreviewedSourceId = s2.body.data.id;
});

after(async () => {
  await api.stop();
  await server.close();
  await pool.end();
  await owner.end();
  await rm(storageDir, { recursive: true, force: true });
});

const feedBody = (over = {}) => ({
  key: `feed-${Math.random().toString(36).slice(2, 10)}`, name: 'SYNTHETIC award document', sourceId, connector: 'http_document',
  targetUrl: server.url('/award.txt'), ...over,
});

describe('access', () => {
  test('the ingestion API is invisible to non-staff', async () => {
    for (const p of [`${A}/feeds`, `${A}/changes`, `${A}/connectors`]) {
      assert.equal((await people.user.client.get(p)).status, 404, p);
    }
    assert.equal((await people.user.client.post(`${A}/feeds`, feedBody())).status, 404);
  });

  test('editors can read and review but not manage feeds', async () => {
    assert.equal((await people.kb_editor.client.get(`${A}/feeds`)).status, 200);
    assert.equal((await people.kb_editor.client.post(`${A}/feeds`, feedBody())).status, 403);
  });

  test('connectors report allowed hosts and whether MAPD is configured, without exposing the key', async () => {
    const r = await people.kb_editor.client.get(`${A}/connectors`);
    const mapd = r.body.data.find((c) => c.key === 'fwc_mapd');
    assert.equal(mapd.configured, false);
    assert.deepEqual(mapd.allowedHosts, ['api.fwc.gov.au']);
    assert.ok(r.body.data.find((c) => c.key === 'http_document').allowedHosts.includes(server.host));
  });
});

describe('feed management', () => {
  test('target URLs are checked against the policy', async () => {
    const pub = people.kb_publisher.client;
    const cases = [
      [{ targetUrl: 'https://not-allowed.example/x' }, /not in the allowed list/],
      [{ targetUrl: 'https://www.example.gov.au/x?api_key=1' }, /credentials in the query string/],
      [{ connector: 'fwc_mapd', targetUrl: 'https://www.example.gov.au/x' }, /MAPD feeds must target https:\/\/api\.fwc\.gov\.au/],
      [{ acceptMediaTypes: ['image/png'] }, /supported document types/],
    ];
    for (const [over, pattern] of cases) {
      const r = await pub.post(`${A}/feeds`, feedBody(over));
      assert.equal(r.status, 400, JSON.stringify(over));
      assert.match(JSON.stringify(r.body.error), pattern);
    }
  });

  test('a feed cannot be enabled until its source terms of use have been reviewed', async () => {
    const pub = people.kb_publisher.client;
    const r = await pub.post(`${A}/feeds`, feedBody({ sourceId: unreviewedSourceId, enabled: true }));
    assert.equal(r.status, 409);
    assert.match(r.body.error.message, /terms of use/i);
    const disabled = await pub.post(`${A}/feeds`, feedBody({ sourceId: unreviewedSourceId }));
    assert.equal(disabled.status, 201);
    assert.equal(disabled.body.data.enabled, false);
    assert.equal((await pub.patch(`${A}/feeds/${disabled.body.data.id}`, { enabled: true })).status, 409);
  });

  test('create, enable, disable and update a feed; identity fields are fixed', async () => {
    const pub = people.kb_publisher.client;
    const c = await pub.post(`${A}/feeds`, feedBody({ checkIntervalMinutes: 60 }));
    assert.equal(c.status, 201);
    const feed = c.body.data;
    assert.equal(feed.nextCheckAt, null);
    const enabled = await pub.patch(`${A}/feeds/${feed.id}`, { enabled: true });
    assert.equal(enabled.body.data.enabled, true);
    assert.ok(enabled.body.data.nextCheckAt);
    const disabled = await pub.patch(`${A}/feeds/${feed.id}`, { enabled: false, acceptMediaTypes: ['text/plain'] });
    assert.equal(disabled.body.data.nextCheckAt, null);
    assert.deepEqual(disabled.body.data.acceptMediaTypes, ['text/plain']);
    assert.equal((await pub.patch(`${A}/feeds/${feed.id}`, { connector: 'fwc_mapd' })).status, 400);
    assert.equal((await pub.patch(`${A}/feeds/${feed.id}`, { checkIntervalMinutes: 5 })).status, 400);
    assert.equal((await pub.post(`${A}/feeds`, feedBody({ key: feed.key }))).status, 409);
    const { rows } = await owner.query("SELECT action FROM audit.events WHERE target_id = $1 ORDER BY id", [feed.id]);
    assert.deepEqual(rows.map((r) => r.action), ['ingest.feed.created', 'ingest.feed.updated', 'ingest.feed.updated']);
  });
});

describe('checks, runs and change review', () => {
  let feed;
  let changeId;

  test('a manual check is queued once, run by the worker, and visible as a run with its retrievals', async () => {
    server.serve('/award.txt', { body: 'SYNTHETIC clause 1\nSYNTHETIC rate 1000.00', etag: '"r1"' });
    feed = (await people.kb_publisher.client.post(`${A}/feeds`, feedBody())).body.data;
    const ed = people.kb_editor.client;
    const first = await ed.post(`${A}/feeds/${feed.id}/check`);
    assert.equal(first.status, 202);
    assert.equal(first.body.data.alreadyQueued, false);
    const second = await ed.post(`${A}/feeds/${feed.id}/check`);
    assert.equal(second.body.data.alreadyQueued, true);
    assert.equal(second.body.data.jobId, first.body.data.jobId);

    await runWorker();
    const runs = await ed.get(`${A}/feeds/${feed.id}/runs`);
    assert.equal(runs.body.data.length, 1);
    const run = runs.body.data[0];
    assert.equal(run.status, 'succeeded');
    assert.equal(run.trigger, 'manual');
    assert.equal(run.requestedBy, people.kb_editor.user.id);
    const detail = await ed.get(`${A}/runs/${run.id}`);
    assert.equal(detail.body.data.retrievals.length, 1);
    assert.equal(detail.body.data.retrievals[0].outcome, 'stored');
    assert.equal(detail.body.data.retrievals[0].httpStatus, 200);

    // The preserved document is visible to staff through the knowledgebase API.
    const doc = await ed.get(`/api/v1/source-documents/${run.documentId}`);
    assert.equal(doc.status, 200);
    assert.equal(doc.body.data.retrievalMethod, 'http');
  });

  test('detected changes are listed and reviewed exactly once', async () => {
    server.serve('/award.txt', { body: 'SYNTHETIC clause 1\nSYNTHETIC rate 1030.00', etag: '"r2"' });
    await people.kb_editor.client.post(`${A}/feeds/${feed.id}/check`);
    await runWorker();

    const ed = people.kb_editor.client;
    const open = await ed.get(`${A}/changes?status=open&feedId=${feed.id}`);
    assert.deepEqual(open.body.data.map((c) => c.significance), ['content', 'initial']);
    changeId = open.body.data[0].id;
    assert.equal(open.body.data[0].feedKey, feed.key);
    assert.deepEqual(open.body.data[0].summary.addedSample, ['SYNTHETIC rate 1030.00']);

    const ack = await ed.post(`${A}/changes/${changeId}/acknowledge`, { note: 'Extraction to follow' });
    assert.equal(ack.status, 200);
    assert.equal(ack.body.data.status, 'acknowledged');
    assert.equal(ack.body.data.reviewedBy, people.kb_editor.user.id);
    assert.ok(ack.body.data.reviewedAt);
    assert.equal((await ed.post(`${A}/changes/${changeId}/dismiss`, { note: 'x' })).status, 409);

    const initial = open.body.data[1].id;
    assert.equal((await ed.post(`${A}/changes/${initial}/dismiss`, {})).status, 400, 'dismissing needs a note');
    assert.equal((await ed.post(`${A}/changes/${initial}/dismiss`, { note: 'Baseline' })).body.data.status, 'dismissed');
    const { rows } = await owner.query("SELECT action FROM audit.events WHERE target_type = 'ingest_change' ORDER BY id");
    assert.deepEqual(rows.map((r) => r.action), ['ingest.change.acknowledged', 'ingest.change.dismissed']);
  });

  test('change and run lists paginate', async () => {
    const ed = people.kb_editor.client;
    const page1 = await ed.get(`${A}/changes?limit=1`);
    assert.equal(page1.body.data.length, 1);
    assert.ok(page1.body.meta.page.nextCursor);
    const page2 = await ed.get(`${A}/changes?limit=1&cursor=${page1.body.meta.page.nextCursor}`);
    assert.equal(page2.body.data.length, 1);
    assert.notEqual(page2.body.data[0].id, page1.body.data[0].id);
    const runs = await ed.get(`${A}/feeds/${feed.id}/runs?limit=1`);
    const runs2 = await ed.get(`${A}/feeds/${feed.id}/runs?limit=1&cursor=${runs.body.meta.page.nextCursor}`);
    assert.notEqual(runs2.body.data[0].id, runs.body.data[0].id);
    assert.equal((await ed.get(`${A}/changes?status=bogus`)).status, 400);
  });
});
