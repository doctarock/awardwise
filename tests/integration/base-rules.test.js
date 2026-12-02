/**
 * Generated base rules end to end (ADR-0023): a feed publishes a version
 * (unreviewed, ADR-0022), the worker generates its base rule set and the
 * database publishes it unreviewed; calculations use it and show the flag; a
 * publisher reviews it; people's rules always win. All content is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLogger } from '#platform/logger.js';
import { createFilesystemStorage } from '#platform/storage.js';
import { createWorker } from '#platform/worker-runtime.js';
import { buildRegistry, defaultModules } from '../../apps/worker/src/registry.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';
import { startFixtureServer } from '../helpers/fixture-server.js';

const AA = '/api/v1/admin';
const IA = '/api/v1/admin/ingest';

let pool;
let owner;
let api;
let server;
let storageDir;
let worker;
let feedId;
let instrumentId;
let versionId;
let ruleSetId;
const people = {};
const q = async (sql, params) => (await owner.query(sql, params)).rows;

async function person(role) {
  const c = api.client();
  const user = await c.register(`br-${role}-${Math.random().toString(36).slice(2)}@example.test`, `Synthetic ${role}`);
  if (role !== 'user') await owner.query('INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, $2)', [user.id, role.replace(/2$/, '')]);
  return { client: c, user };
}

async function runWorker() {
  for (let i = 0; i < 30; i++) {
    await owner.query("UPDATE platform.jobs SET run_at = now() WHERE status = 'pending'");
    const started = await worker.tick();
    await worker.drain();
    const busy = (await q("SELECT count(*)::int AS n FROM platform.jobs WHERE status IN ('pending', 'running') AND queue IN ('default', 'rules')"))[0].n;
    const undispatched = (await q('SELECT count(*)::int AS n FROM platform.outbox_events WHERE dispatched_at IS NULL'))[0].n;
    if (!started && !busy && !undispatched) return;
  }
}

const evaluateBody = (classificationKey, date) => ({
  input: { employee: { classificationKey, employmentType: 'full_time' }, shifts: [{ id: 's1', start: `${date}T09:00`, end: `${date}T13:00` }] },
});

before(async () => {
  await resetTestDatabase();
  pool = appPool(6);
  owner = ownerPool();
  server = await startFixtureServer();
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-baserules-'));
  api = await startApi(pool, { STORAGE_PATH: storageDir, INGEST_ALLOWED_HOSTS: server.host, INGEST_ALLOW_INSECURE_HTTP: 'true' });
  const { handlers, subscriptions, periodicTasks } = buildRegistry(
    defaultModules({ config: api.config, storage: createFilesystemStorage(storageDir), version: 'test' }),
  );
  worker = createWorker({ pool, logger: createLogger({ level: 'silent' }), handlers, subscriptions, periodicTasks, workerId: 'baserules', queues: ['default', 'rules'], concurrency: 1 });
  for (const role of ['kb_editor', 'kb_publisher', 'kb_publisher2', 'user']) people[role] = await person(role);
  const pub = people.kb_publisher.client;
  const sourceId = (await pub.post(`${AA}/sources`, {
    key: 'synthetic-baserules', name: 'SYNTHETIC base rules source', authority: 'Nobody', kind: 'website', isSynthetic: true, termsReviewedOn: '2026-11-24',
  })).body.data.id;
  feedId = (await pub.post(`${IA}/feeds`, {
    key: 'synthetic-baserules', name: 'SYNTHETIC award JSON', sourceId, connector: 'http_document', targetUrl: server.url('/award.json'), parser: 'awardwise_content_json',
  })).body.data.id;
});

after(async () => {
  await api.stop();
  await server.close();
  await pool.end();
  await owner.end();
  await rm(storageDir, { recursive: true, force: true });
});

describe('generated base rules', () => {
  test('a newly published version gets a base rule set at once, unreviewed, with its gaps', async () => {
    const doc = await readFile(new URL('../fixtures/rules/base-rules-award.json', import.meta.url), 'utf8');
    server.serve('/award.json', { body: doc, type: 'application/json' });
    assert.equal((await people.kb_editor.client.post(`${IA}/feeds/${feedId}/check`)).status, 202);
    await runWorker();

    const [v] = await q("SELECT v.id, v.instrument_id, v.review_status FROM kb.instrument_versions v JOIN kb.instruments i ON i.id = v.instrument_id WHERE i.code = 'SYN000500'");
    assert.equal(v.review_status, 'unreviewed');
    versionId = v.id;
    instrumentId = v.instrument_id;
    const sets = (await people.kb_editor.client.get(`${AA}/instruments/${instrumentId}/rule-sets`)).body.data;
    assert.equal(sets.length, 1);
    const rs = sets[0];
    ruleSetId = rs.id;
    assert.deepEqual([rs.status, rs.reviewStatus, rs.publishedBy, rs.sourceVersionId, rs.effectiveFrom], ['published', 'unreviewed', null, versionId, '2026-07-01']);
    assert.match(rs.versionLabel, /^Base rules \(generated\)/);
    assert.match(rs.generation.generator, /^awardwise-base-rules\//);
    assert.ok(rs.generation.gaps.length >= 5);
    assert.equal(rs.generation.versionId, versionId);
    assert.deepEqual(rs.definition.penalties.map((p) => p.componentFamily).sort(), ['fwc:penalty:1', 'fwc:penalty:2']);
    const [ev] = await q("SELECT actor_type, details FROM audit.events WHERE action = 'kb.rule_set.generated'");
    assert.equal(ev.actor_type, 'system');
  });

  test('calculations use it and show both flags; a gap day is refused', async () => {
    const r = await people.kb_editor.client.post(`${AA}/instruments/${instrumentId}/evaluate`, evaluateBody('level-1', '2026-07-05'));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.totals.amount, '240.00');
    assert.deepEqual([r.body.data.kbReviewStatus, r.body.data.ruleSetReviewStatus], ['unreviewed', 'unreviewed']);
    const sat = await people.kb_editor.client.post(`${AA}/instruments/${instrumentId}/evaluate`, evaluateBody('level-1', '2026-07-04'));
    assert.equal(sat.status, 422);
    assert.equal(sat.body.error.details.reason, 'rule_not_modelled');
  });

  test('the preview shows the same rules without storing anything; regeneration of unchanged content changes nothing', async () => {
    const preview = await people.kb_editor.client.get(`${AA}/versions/${versionId}/base-rules`);
    assert.equal(preview.status, 200);
    const [stored] = await q('SELECT definition FROM kb.rule_sets WHERE id = $1', [ruleSetId]);
    assert.deepEqual(preview.body.data.definition, stored.definition);
    assert.equal((await people.user.client.get(`${AA}/versions/${versionId}/base-rules`)).status, 404, 'staff only');
    assert.equal((await people.kb_editor.client.post(`${AA}/versions/${versionId}/base-rules`)).status, 202);
    await runWorker();
    const [job] = await q("SELECT result FROM platform.jobs WHERE job_type = 'ingest.generate_base_rules' ORDER BY created_at DESC LIMIT 1");
    assert.equal(job.result.outcome, 'unchanged');
    assert.equal((await q('SELECT count(*)::int AS n FROM kb.rule_sets'))[0].n, 1);
  });

  test('only publishers review it, once', async () => {
    assert.equal((await people.kb_editor.client.post(`${AA}/rule-sets/${ruleSetId}/review`, {})).status, 403);
    const r = await people.kb_publisher.client.post(`${AA}/rule-sets/${ruleSetId}/review`, { note: 'SYNTHETIC: checked against the award' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.data.reviewStatus, r.body.data.reviewedBy], ['reviewed', people.kb_publisher.user.id]);
    assert.equal((await people.kb_publisher2.client.post(`${AA}/rule-sets/${ruleSetId}/review`, {})).status, 409);
    const e = await people.kb_editor.client.post(`${AA}/instruments/${instrumentId}/evaluate`, evaluateBody('level-2', '2026-07-06'));
    assert.equal(e.body.data.ruleSetReviewStatus, 'reviewed');
  });

  test('people\'s rules win: once they cover the version, generation leaves them alone', async () => {
    const [stored] = await q('SELECT definition FROM kb.rule_sets WHERE id = $1', [ruleSetId]);
    const definition = { ...stored.definition, notModelled: [] }; // people decide Saturday is ordinary time here
    const draft = await people.kb_editor.client.post(`${AA}/instruments/${instrumentId}/rule-sets`, {
      versionLabel: 'SYNTHETIC people rules', effectiveFrom: '2026-07-01', definition,
    });
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    await people.kb_editor.client.post(`${AA}/rule-sets/${draft.body.data.id}/submit`);
    const pub = await people.kb_publisher.client.post(`${AA}/rule-sets/${draft.body.data.id}/publish`);
    assert.equal(pub.status, 200, JSON.stringify(pub.body));
    const [gen] = await q('SELECT status, withdrawn_reason FROM kb.rule_sets WHERE id = $1', [ruleSetId]);
    assert.deepEqual(gen, { status: 'withdrawn', withdrawn_reason: 'Replaced by rules written by people.' }, 'same start: the generated set is replaced');

    assert.equal((await people.kb_editor.client.post(`${AA}/versions/${versionId}/base-rules`)).status, 202);
    await runWorker();
    const [job] = await q("SELECT result FROM platform.jobs WHERE job_type = 'ingest.generate_base_rules' ORDER BY created_at DESC LIMIT 1");
    assert.equal(job.result.outcome, 'people_rules_in_effect');
    const sat = await people.kb_editor.client.post(`${AA}/instruments/${instrumentId}/evaluate`, evaluateBody('level-1', '2026-07-04'));
    assert.equal(sat.status, 200, JSON.stringify(sat.body));
    assert.equal(sat.body.data.ruleSetReviewStatus, 'reviewed');
  });
});
