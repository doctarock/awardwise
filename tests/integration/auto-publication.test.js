/**
 * Automatic publication end to end: co-signed policies (ADR-0012) and
 * unreviewed publication (ADR-0022). Policy API, feed
 * retrieval from a local fixture server, extraction and kb.auto_publish in
 * the in-process worker, against a real PostgreSQL. All content is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '#platform/logger.js';
import { createFilesystemStorage } from '#platform/storage.js';
import { createWorker } from '#platform/worker-runtime.js';
import { buildRegistry, defaultModules } from '../../apps/worker/src/registry.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';
import { startFixtureServer } from '../helpers/fixture-server.js';

const FIXTURES = fileURLToPath(new URL('../fixtures/parsers/awardwise_content_json/', import.meta.url));
const AA = '/api/v1/admin';
const IA = '/api/v1/admin/ingest';
const CODE = 'SYN000300';

let pool;
let owner;
let api;
let server;
let storageDir;
let worker;
let sourceId;
let instrumentId;
let feedId;
let today;
let v1VersionId;
let v2VersionId;
let policyId;
const people = {};

const q = async (sql, params) => (await owner.query(sql, params)).rows;
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

async function fixture(name, over = {}) {
  const doc = JSON.parse(await readFile(path.join(FIXTURES, `${name}.input.json`), 'utf8'));
  doc.instrument.code = CODE;
  Object.assign(doc.version, over);
  return doc;
}

/** Scale every amount of a document by `factor` (a decimal string), exact to 4 places, half-up. */
function scaleAmounts(doc, factor) {
  const f = BigInt(factor.replace('.', '')) ;
  const fScale = 10n ** BigInt(factor.split('.')[1]?.length ?? 0);
  for (const p of doc.content.payComponents) {
    if (!p.amount) continue;
    const [i, d = ''] = p.amount.split('.');
    const scaled = BigInt(i + d.padEnd(4, '0')) * f; // × 10^4 × fScale
    const v = (scaled * 2n + fScale) / (2n * fScale);
    p.amount = `${v / 10000n}.${(v % 10000n).toString().padStart(4, '0')}`;
  }
  return doc;
}

async function person(role) {
  const c = api.client();
  const user = await c.register(`ap-${role}-${Math.random().toString(36).slice(2)}@example.test`, `Synthetic ${role}`);
  if (role !== 'user') await owner.query('INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, $2)', [user.id, role.replace(/2$/, '')]);
  return { client: c, user };
}

async function runWorker(times = 3) {
  for (let i = 0; i < times; i++) {
    await owner.query("UPDATE platform.jobs SET run_at = now() WHERE status = 'pending'");
    await worker.tick();
    await worker.drain();
  }
}

/** Serve `doc` from the feed URL, check the feed, and return the resulting extraction (via the API). */
async function publishToFeed(doc) {
  server.serve('/award.json', { body: JSON.stringify(doc), type: 'application/json' });
  const before = await q('SELECT count(*)::int AS n FROM ingest.extractions');
  assert.equal((await people.kb_editor.client.post(`${IA}/feeds/${feedId}/check`)).status, 202);
  await runWorker();
  const [row] = await q('SELECT e.id FROM ingest.extractions e ORDER BY e.requested_at DESC LIMIT 1');
  assert.equal((await q('SELECT count(*)::int AS n FROM ingest.extractions'))[0].n, before[0].n + 1, 'one new extraction');
  return (await people.kb_editor.client.get(`${IA}/extractions/${row.id}`)).body.data;
}

before(async () => {
  await resetTestDatabase();
  pool = appPool(6);
  owner = ownerPool();
  server = await startFixtureServer();
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-autopub-'));
  api = await startApi(pool, { STORAGE_PATH: storageDir, INGEST_ALLOWED_HOSTS: server.host, INGEST_ALLOW_INSECURE_HTTP: 'true' });
  const { handlers, subscriptions, periodicTasks } = buildRegistry(
    defaultModules({ config: api.config, storage: createFilesystemStorage(storageDir), version: 'test' }),
  );
  worker = createWorker({ pool, logger: createLogger({ level: 'silent' }), handlers, subscriptions, periodicTasks, workerId: 'autopub', concurrency: 1 });
  for (const role of ['kb_editor', 'kb_publisher', 'kb_publisher2', 'user']) people[role] = await person(role);
  today = (await q('SELECT current_date::text AS d'))[0].d;

  const pub = people.kb_publisher.client;
  sourceId = (await pub.post(`${AA}/sources`, {
    key: 'synthetic-autopub', name: 'SYNTHETIC auto-publication source', authority: 'Nobody', kind: 'website', isSynthetic: true, termsReviewedOn: '2026-11-24',
  })).body.data.id;
  instrumentId = (await pub.post(`${AA}/instruments`, {
    instrumentType: 'modern_award', code: CODE, title: 'SYNTHETIC Auto-publication Award', authority: 'Nobody', sourceId,
  })).body.data.id;
  feedId = (await pub.post(`${IA}/feeds`, {
    key: 'synthetic-autopub', name: 'SYNTHETIC award JSON', sourceId, connector: 'http_document', targetUrl: server.url('/award.json'), parser: 'awardwise_content_json',
  })).body.data.id;
});

after(async () => {
  await api.stop();
  await server.close();
  await pool.end();
  await owner.end();
  await rm(storageDir, { recursive: true, force: true });
});

const policyBody = (over = {}) => ({
  instrumentId, feedId, maxIncreasePercent: '5', validFrom: today, expiresOn: addDays(today, 300), rationale: 'SYNTHETIC: annual wage review increases', ...over,
});

describe('co-signed policies (API)', () => {
  test('only publishers create them, within the review threshold and at most a year', async () => {
    assert.equal((await people.user.client.get(`${AA}/publication-policies`)).status, 404);
    assert.equal((await people.kb_editor.client.post(`${AA}/publication-policies`, policyBody())).status, 403);
    const pub = people.kb_publisher.client;
    for (const [over, re] of [
      [{ maxIncreasePercent: '12' }, /review threshold \(10%\)/],
      [{ maxIncreasePercent: '0' }, /more than 0/],
      [{ maxIncreasePercent: '4.567' }, /up to 2 decimal places/],
      [{ expiresOn: addDays(today, 367) }, /at most 366 days/],
      [{ expiresOn: today }, /after validFrom/],
    ]) {
      const r = await pub.post(`${AA}/publication-policies`, policyBody(over));
      assert.equal(r.status, 400, JSON.stringify(over));
      assert.match(JSON.stringify(r.body), re);
    }
  });

  test('the creator cannot approve; a second publisher can; renewal replaces the active policy', async () => {
    const created = await people.kb_publisher.client.post(`${AA}/publication-policies`, policyBody({ maxIncreasePercent: '4' }));
    assert.equal(created.status, 201);
    assert.equal(created.body.data.status, 'pending_approval');
    const first = created.body.data.id;
    assert.equal((await people.kb_publisher.client.post(`${AA}/publication-policies`, policyBody())).status, 409, 'one pending at a time');
    const own = await people.kb_publisher.client.post(`${AA}/publication-policies/${first}/approve`);
    assert.equal(own.status, 403);
    assert.match(own.body.error.message, /different publisher/);
    assert.equal((await people.kb_editor.client.post(`${AA}/publication-policies/${first}/approve`)).status, 403);
    const ok = await people.kb_publisher2.client.post(`${AA}/publication-policies/${first}/approve`);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.status, 'active');
    assert.equal(ok.body.data.approvedBy, people.kb_publisher2.user.id);

    // Renewal with a 5% band, created by the other publisher and approved by the first.
    const renewal = (await people.kb_publisher2.client.post(`${AA}/publication-policies`, policyBody())).body.data.id;
    const approved = await people.kb_publisher.client.post(`${AA}/publication-policies/${renewal}/approve`);
    assert.equal(approved.body.data.replacedPolicyId, first);
    const list = (await people.kb_editor.client.get(`${AA}/publication-policies?instrumentId=${instrumentId}`)).body.data;
    assert.deepEqual(list.map((p) => [p.id, p.status]).sort(), [[first, 'revoked'], [renewal, 'active']].sort());
    assert.match(list.find((p) => p.id === first).revocationReason, /Replaced by policy/);
    policyId = renewal;
    const audit = await q("SELECT action FROM audit.events WHERE target_type = 'kb_publication_policy' ORDER BY id");
    assert.deepEqual(audit.map((a) => a.action), [
      'kb.publication_policy.created', 'kb.publication_policy.approved', 'kb.publication_policy.created', 'kb.publication_policy.approved',
    ]);
  });
});

describe('automatic publication from a feed', () => {
  test('the first version is published at once, unreviewed, and a publisher reviews it afterwards', async () => {
    const ex = await publishToFeed(await fixture('synthetic-award-v1'));
    assert.equal(ex.status, 'auto_published', JSON.stringify(ex.autoPublication ?? ex.issues));
    assert.equal(ex.autoPublication.outcome, 'published_unreviewed');
    assert.equal(ex.autoPublication.policyId, undefined, 'no policy covers a first version');
    v1VersionId = ex.proposedVersionId;
    const v = (await people.kb_editor.client.get(`${AA}/versions/${v1VersionId}`)).body.data;
    assert.deepEqual([v.status, v.reviewStatus, v.publishedBy, v.autoPublishedPolicyId, v.publishedFromExtractionId], ['published', 'unreviewed', null, null, ex.id]);
    assert.match(v.changeSummary, /NOT YET REVIEWED/);
    // In use at once: ordinary users can read it, and it carries the flag.
    const pub = await people.user.client.get(`/api/v1/instrument-versions/${v1VersionId}`);
    assert.equal(pub.status, 200);
    assert.equal(pub.body.data.reviewStatus, 'unreviewed');

    // Only publishers review; the review changes no content and is recorded.
    assert.equal((await people.kb_editor.client.post(`${AA}/versions/${v1VersionId}/review`, {})).status, 403);
    const r = await people.kb_publisher2.client.post(`${AA}/versions/${v1VersionId}/review`, { note: 'SYNTHETIC: compared with the source' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.data.version.reviewStatus, r.body.data.version.reviewedBy, r.body.data.version.reviewNote],
      ['reviewed', people.kb_publisher2.user.id, 'SYNTHETIC: compared with the source']);
    assert.equal((await people.kb_publisher.client.post(`${AA}/versions/${v1VersionId}/review`, {})).status, 409, 'reviewed once');
    const [ev] = await q("SELECT actor_user_id FROM audit.events WHERE action = 'kb.version.reviewed'");
    assert.equal(ev.actor_user_id, people.kb_publisher2.user.id);
  });

  test('a rate-only increase within the band is published automatically, attributably and audibly', async () => {
    const ex = await publishToFeed(await fixture('synthetic-award-v2-rates'));
    assert.equal(ex.status, 'auto_published', JSON.stringify(ex.autoPublication ?? ex.issues));
    assert.equal(ex.autoPublication.policyId, policyId);
    v2VersionId = ex.proposedVersionId;
    const v = (await people.kb_editor.client.get(`${AA}/versions/${v2VersionId}`)).body.data;
    assert.equal(v.status, 'published');
    assert.equal(v.autoPublishedPolicyId, policyId);
    assert.equal(v.reviewStatus, 'reviewed', 'the co-signed policy is the review');
    assert.equal(v.publishedBy, null);
    assert.equal(v.effectiveFrom, '2027-07-01');
    assert.equal(v.supersedesVersionId, v1VersionId);
    assert.equal(v.provenance.extraction.id, ex.id);
    assert.equal(v.provenance.autoPublication.createdBy, people.kb_publisher2.user.id);
    assert.equal(v.provenance.autoPublication.approvedBy, people.kb_publisher.user.id);
    assert.deepEqual(v.validation.errors, []);
    assert.equal(v.content.payComponents.find((p) => p.key === 'min:level-1:hourly').amount, '25.8750');
    const prev = (await people.kb_editor.client.get(`${AA}/versions/${v1VersionId}`)).body.data;
    assert.deepEqual([prev.status, prev.effectiveTo], ['superseded', '2027-07-01']);
    // Visible to ordinary users as published law, and in the platform audit log as a system action.
    assert.equal((await people.user.client.get(`/api/v1/instrument-versions/${v2VersionId}`)).status, 200);
    const log = (await people.kb_editor.client.get(`${AA}/audit-events`)).status;
    assert.equal(log, 403, 'editors cannot read the platform audit log');
    const [ev] = await q("SELECT * FROM audit.events WHERE action = 'kb.version.auto_published' AND details ->> 'policyId' = $1", [policyId]);
    assert.equal(ev.actor_type, 'system');
    assert.equal(ev.details.reviewStatus, 'reviewed');
  });

  test('an increase beyond the band is published unreviewed, with the policy reasons recorded', async () => {
    const v3 = scaleAmounts(await fixture('synthetic-award-v2-rates', { label: 'SYNTHETIC consolidation 3', effectiveFrom: '2028-07-01', publishedOn: '2028-06-15' }), '1.08');
    const ex = await publishToFeed(v3);
    assert.equal(ex.status, 'auto_published', JSON.stringify(ex.issues));
    assert.equal(ex.comparison.changeClass, 'rate_only');
    assert.equal(ex.comparison.previousVersionId, v2VersionId);
    assert.equal(ex.autoPublication.outcome, 'published_unreviewed');
    assert.deepEqual(ex.autoPublication.policyReasons, ["4 rate(s) increase by more than the policy's 5.00%."]);
    const v = (await people.kb_editor.client.get(`${AA}/versions/${ex.proposedVersionId}`)).body.data;
    assert.deepEqual([v.reviewStatus, v.autoPublishedPolicyId, v.supersedesVersionId], ['unreviewed', null, v2VersionId]);
  });

  test('staff uploads are never published automatically, even with an active policy', async () => {
    const doc = scaleAmounts(await fixture('synthetic-award-v2-rates', { label: 'SYNTHETIC uploaded', effectiveFrom: '2028-10-01' }), '1.10');
    const res = await fetch(`${api.baseUrl}${AA}/sources/${sourceId}/documents`, {
      method: 'POST',
      headers: { cookie: people.kb_editor.client.cookie, 'x-csrf-token': people.kb_editor.client.csrf, 'content-type': 'application/json', 'x-filename': 'upload.json' },
      body: JSON.stringify(doc),
    });
    const docId = (await res.json()).data.id;
    const r = await people.kb_editor.client.post(`${IA}/extractions`, { documentId: docId, parser: 'awardwise_content_json' });
    await runWorker(1);
    const ex = (await people.kb_editor.client.get(`${IA}/extractions/${r.body.data.id}`)).body.data;
    assert.equal(ex.status, 'ready');
    assert.equal(ex.comparison.changeClass, 'rate_only');
    assert.equal(ex.autoPublication.outcome, 'not_eligible');
    assert.match(ex.autoPublication.reasons.join(' '), /staff upload is published by people/);
  });

  test('after revocation a rate-only increase is published unreviewed, not under the policy', async () => {
    const r = await people.kb_editor.client.post(`${AA}/publication-policies/${policyId}/revoke`, { reason: 'SYNTHETIC: pausing automatic publication' });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.status, 'revoked');
    assert.equal((await people.kb_editor.client.post(`${AA}/publication-policies/${policyId}/revoke`, { reason: 'again' })).status, 409);
    const v4 = scaleAmounts(await fixture('synthetic-award-v2-rates', { label: 'SYNTHETIC consolidation 4', effectiveFrom: '2029-07-01' }), '1.02');
    const ex = await publishToFeed(v4);
    assert.equal(ex.status, 'auto_published');
    assert.equal(ex.autoPublication.outcome, 'published_unreviewed');
    assert.equal(ex.autoPublication.policyReasons, undefined, 'no active policy, so no policy check');
    assert.equal((await q('SELECT count(*)::int AS n FROM kb.instrument_versions WHERE auto_published_policy_id IS NOT NULL'))[0].n, 1);
    assert.equal((await q("SELECT count(*)::int AS n FROM kb.instrument_versions WHERE review_status = 'unreviewed'"))[0].n, 2);
  });
});

describe('staff are notified (ADR-0013)', () => {
  test('every staff member is told about the automatic publication, each extraction awaiting a decision, and each change', async () => {
    // One verified publisher, to check that email follows the defaults (on for automatic publication only).
    await owner.query('UPDATE identity.users SET email_verified_at = CASE WHEN id = $1 THEN now() END', [people.kb_publisher.user.id]);
    const { handlers, subscriptions } = buildRegistry(defaultModules({ config: { ...api.config, MAIL_DRIVER: 'disabled' }, version: 'test' }));
    const notifier = createWorker({ pool, logger: createLogger({ level: 'silent' }), handlers, subscriptions, workerId: 'autopub-notify', queues: ['notify'], concurrency: 2 });
    for (let i = 0; i < 30; i++) {
      await owner.query("UPDATE platform.jobs SET run_at = now() WHERE status = 'pending'");
      const started = await notifier.tick();
      await notifier.drain();
      if (!started && !(await q("SELECT 1 FROM platform.jobs WHERE queue = 'notify' AND status IN ('pending', 'running')")).length) break;
    }
    assert.deepEqual(await q("SELECT job_type, status, last_error FROM platform.jobs WHERE queue = 'notify' AND status <> 'succeeded'"), []);

    const extractions = await q('SELECT id, status FROM ingest.extractions ORDER BY requested_at');
    for (const role of ['kb_editor', 'kb_publisher', 'kb_publisher2']) {
      const { data } = (await people[role].client.get('/api/v1/notifications?limit=100')).body;
      const byKind = (k) => data.filter((n) => n.kind === k);
      const autos = byKind('kb.version_auto_published');
      assert.equal(autos.length, 4, role);
      const auto = autos.find((n) => n.link === `/admin/#/versions/${v2VersionId}`);
      assert.equal(auto.title, 'SYNTHETIC Auto-publication Award: version SYNTHETIC consolidation 2 (rates) was published automatically');
      assert.equal(autos.filter((n) => /was published automatically, unreviewed$/.test(n.title)).length, 3, role);
      // Only the staff upload still waits for people; everything from the feed was published.
      assert.deepEqual(extractions.map((e) => e.status).sort(), ['auto_published', 'auto_published', 'auto_published', 'auto_published', 'ready']);
      const awaiting = byKind('ingest.extraction_awaiting_decision');
      assert.deepEqual(awaiting.map((n) => n.link).sort(),
        extractions.filter((e) => e.status === 'ready').map((e) => `/admin/#/ingest/extractions/${e.id}`).sort(), role);
      assert.ok(awaiting.some((n) => /not eligible for automatic publication/.test(n.body)));
      assert.equal(byKind('ingest.change_detected').length, 4, role);
    }
    assert.deepEqual((await people.user.client.get('/api/v1/notifications')).body.data, [], 'not staff, nothing');
    const emails = await q('SELECT user_id, kind, status FROM notify.email_messages WHERE notification_id IS NOT NULL');
    assert.deepEqual(emails, Array.from({ length: 4 }, () => ({ user_id: people.kb_publisher.user.id, kind: 'kb.version_auto_published', status: 'suppressed' })),
      'only the verified publisher, only for the kind emailed by default; mail is disabled in this test so it is suppressed');
  });
});
