/**
 * Extraction and validation (Milestone 005) end to end: staff API, the
 * worker (in-process) and a real PostgreSQL. Feeds are served by a local
 * fixture server; nothing touches the network. All content is SYNTHETIC.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enqueueJob } from '#platform/jobs.js';
import { createLogger } from '#platform/logger.js';
import { createFilesystemStorage } from '#platform/storage.js';
import { createWorker } from '#platform/worker-runtime.js';
import { EXTRACT_JOB } from '#ingest/extraction.js';
import { comparableContent } from '#ingest/validation.js';
import { buildRegistry, defaultModules } from '../../apps/worker/src/registry.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';
import { startFixtureServer } from '../helpers/fixture-server.js';

const FIXTURES = fileURLToPath(new URL('../fixtures/parsers/awardwise_content_json/', import.meta.url));
const IA = '/api/v1/admin/ingest';
const PARSER = 'awardwise_content_json';

let pool;
let owner;
let api;
let server;
let storageDir;
let worker;
let sourceId;
let instrumentId;
let v1Doc;
let v1Version;
const people = {};

const q = async (sql, params) => (await owner.query(sql, params)).rows;
const fixtureJson = async (name) => JSON.parse(await readFile(path.join(FIXTURES, `${name}.input.json`), 'utf8'));

async function person(role) {
  const c = api.client();
  const user = await c.register(`extract-${role}-${Math.random().toString(36).slice(2)}@example.test`, `Synthetic ${role}`);
  if (role !== 'user') await owner.query('INSERT INTO identity.platform_admins (user_id, role) VALUES ($1, $2)', [user.id, role.replace(/2$/, '')]);
  return { client: c, user };
}

/** Upload a document as staff (raw body), returning the document DTO. */
async function upload(client, body, { type = 'application/json', filename = 'synthetic.json' } = {}) {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body, null, 2));
  const res = await fetch(`${api.baseUrl}/api/v1/admin/sources/${sourceId}/documents`, {
    method: 'POST',
    headers: { cookie: client.cookie, 'x-csrf-token': client.csrf, 'content-type': type, 'x-filename': filename, accept: 'application/json' },
    body: raw,
  });
  const json = await res.json();
  assert.ok([200, 201].includes(res.status), JSON.stringify(json));
  return json.data;
}

async function runWorker(times = 1) {
  for (let i = 0; i < times; i++) {
    await owner.query("UPDATE platform.jobs SET run_at = now() WHERE status = 'pending'");
    await worker.tick();
    await worker.drain();
  }
}

/** Request an extraction through the API and let the worker run it. */
async function extract(documentId, parser = PARSER, client = people.kb_editor.client) {
  const r = await client.post(`${IA}/extractions`, { documentId, parser });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  await runWorker();
  const got = await client.get(`${IA}/extractions/${r.body.data.id}`);
  assert.equal(got.status, 200);
  return got.body.data;
}

const codes = (ex) => ex.issues.map((i) => `${i.severity}:${i.code}`).sort();

before(async () => {
  await resetTestDatabase();
  pool = appPool(6);
  owner = ownerPool();
  server = await startFixtureServer();
  storageDir = await mkdtemp(path.join(tmpdir(), 'aw-extract-'));
  api = await startApi(pool, {
    STORAGE_PATH: storageDir, INGEST_ALLOWED_HOSTS: server.host, INGEST_ALLOW_INSECURE_HTTP: 'true',
    FWC_MAPD_BASE_URL: `http://${server.host}/mapd`, FWC_MAPD_SUBSCRIPTION_KEY: 'test-subscription-key-not-real', MAPD_REQUEST_INTERVAL_MS: '60',
  });
  const { handlers, subscriptions, periodicTasks } = buildRegistry(
    defaultModules({ config: api.config, storage: createFilesystemStorage(storageDir), version: 'test' }),
  );
  worker = createWorker({ pool, logger: createLogger({ level: 'silent' }), handlers, subscriptions, periodicTasks, workerId: 'extract', concurrency: 1 });
  for (const role of ['kb_editor', 'kb_publisher', 'kb_publisher2', 'user']) people[role] = await person(role);

  const pub = people.kb_publisher.client;
  sourceId = (await pub.post('/api/v1/admin/sources', {
    key: 'synthetic-extract', name: 'SYNTHETIC extraction source', authority: 'Nobody', kind: 'document', isSynthetic: true, termsReviewedOn: '2026-11-24',
  })).body.data.id;
  instrumentId = (await pub.post('/api/v1/admin/instruments', {
    instrumentType: 'modern_award', code: 'SYN000100', title: 'SYNTHETIC Test Award 2026 (not a real award)', authority: 'Nobody', sourceId,
  })).body.data.id;
});

after(async () => {
  await api.stop();
  await server.close();
  await pool.end();
  await owner.end();
  await rm(storageDir, { recursive: true, force: true });
});

describe('access and requests', () => {
  test('the extraction API is invisible to non-staff', async () => {
    const u = people.user.client;
    for (const p of [`${IA}/parsers`, `${IA}/extractions`]) assert.equal((await u.get(p)).status, 404, p);
    assert.equal((await u.post(`${IA}/extractions`, { documentId: '00000000-0000-4000-8000-000000000000', parser: PARSER })).status, 404);
  });

  test('parsers are listed with their versions', async () => {
    const r = await people.kb_editor.client.get(`${IA}/parsers`);
    assert.deepEqual(r.body.data.map((p) => [p.name, p.version]), [[PARSER, '1.0.0'], ['fwc_mapd_award', '1.1.0']]);
  });

  test('requests are checked: the parser must exist and read the document type; a pending request is reused', async () => {
    const ed = people.kb_editor.client;
    const text = await upload(ed, 'SYNTHETIC plain text', { type: 'text/plain', filename: 'synthetic.txt' });
    const wrongType = await ed.post(`${IA}/extractions`, { documentId: text.id, parser: PARSER });
    assert.equal(wrongType.status, 400);
    assert.match(JSON.stringify(wrongType.body), /reads application\/json/);
    assert.equal((await ed.post(`${IA}/extractions`, { documentId: text.id, parser: 'pdf_magic' })).status, 400);
    assert.equal((await ed.post(`${IA}/extractions`, { documentId: '00000000-0000-4000-8000-000000000000', parser: PARSER })).status, 400);

    v1Doc = await upload(ed, await fixtureJson('synthetic-award-v1'), { filename: 'synthetic-award-v1.json' });
    const first = await ed.post(`${IA}/extractions`, { documentId: v1Doc.id, parser: PARSER });
    const second = await ed.post(`${IA}/extractions`, { documentId: v1Doc.id, parser: PARSER });
    assert.equal(first.status, 202);
    assert.equal(first.body.data.status, 'pending');
    assert.equal(second.body.data.id, first.body.data.id);
    assert.equal(second.body.data.alreadyRequested, true);
    const audit = await q("SELECT count(*)::int AS n FROM audit.events WHERE action = 'ingest.extraction.requested' AND target_id = $1", [first.body.data.id]);
    assert.equal(audit[0].n, 1);
  });
});

describe('a first version: extract, propose, publish', () => {
  let ex;

  test('the worker extracts the document; with no published version it is ready and classed initial', async () => {
    await runWorker();
    const list = await people.kb_editor.client.get(`${IA}/extractions?documentId=${v1Doc.id}`);
    assert.equal(list.body.data.length, 1);
    ex = list.body.data[0];
    assert.equal(ex.status, 'ready', JSON.stringify(ex.issues));
    assert.equal(ex.parserVersion, '1.0.0');
    assert.deepEqual(ex.instrument, { type: 'modern_award', code: 'SYN000100', id: instrumentId, title: 'SYNTHETIC Test Award 2026 (not a real award)' });
    assert.equal(ex.effectiveFrom, '2026-07-01');
    assert.equal(ex.comparison.changeClass, 'initial');
    assert.deepEqual(ex.counts, { clauses: 6, definitions: 1, crossReferences: 1, classifications: 3, payComponents: 5 });
    assert.equal(ex.declaredSynthetic, true);
    assert.match(ex.outputSha256, /^[0-9a-f]{64}$/);
    const out = await people.kb_editor.client.get(`${IA}/extractions/${ex.id}/output`);
    assert.equal(out.body.data.content.payComponents[0].amount, '25.00');
    const events = await q("SELECT payload FROM platform.outbox_events WHERE event_type = 'ingest.extraction_completed' AND aggregate_id = $1", [ex.id]);
    assert.deepEqual(events.map((e) => e.payload.status), ['ready']);
  });

  test('running the same extraction again changes nothing', async () => {
    await enqueueJob(pool, { type: EXTRACT_JOB, payload: { extractionId: ex.id } });
    await runWorker();
    const [job] = await q("SELECT * FROM platform.jobs WHERE job_type = $1 AND status = 'succeeded' ORDER BY created_at DESC LIMIT 1", [EXTRACT_JOB]);
    assert.equal(job.result.repeated, true);
    const [row] = await q('SELECT completed_at, output_sha256 FROM ingest.extractions WHERE id = $1', [ex.id]);
    assert.equal(row.output_sha256, ex.outputSha256);
  });

  test('a ready extraction becomes a draft version with the extracted content and provenance', async () => {
    const ed = people.kb_editor.client;
    const r = await ed.post(`${IA}/extractions/${ex.id}/propose`, { changeSummary: 'SYNTHETIC first version' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    v1Version = r.body.data.version;
    assert.equal(v1Version.status, 'draft');
    assert.equal(v1Version.versionLabel, 'SYNTHETIC consolidation 1');
    assert.equal(v1Version.effectiveFrom, '2026-07-01');
    assert.equal(v1Version.commencementBasis, 'first_full_pay_period_on_or_after');
    assert.equal(v1Version.sourceDocumentId, v1Doc.id);
    assert.deepEqual(v1Version.provenance.extraction, { id: ex.id, parser: PARSER, parserVersion: '1.0.0', outputSha256: ex.outputSha256, changeClass: 'initial' });
    assert.equal(r.body.data.extraction.status, 'proposed');
    assert.equal(r.body.data.extraction.proposedVersionId, v1Version.id);

    const v = (await ed.get(`/api/v1/admin/versions/${v1Version.id}`)).body.data;
    assert.equal(v.content.payComponents.length, 5);
    assert.equal(v.content.payComponents.find((p) => p.key === 'min:level-1:hourly').amount, '25.0000');
    assert.deepEqual(v.validation.errors, []);

    // The database's clause hashes equal the ones validation computes, so comparisons line up.
    const stored = await q('SELECT clause_key, heading, body, content_hash FROM kb.clauses WHERE instrument_version_id = $1', [v1Version.id]);
    const computed = comparableContent({ clauses: stored, definitions: [], crossReferences: [], classifications: [], payComponents: [] }).clauses;
    assert.deepEqual(computed.map((c) => c.content_hash), stored.map((c) => c.content_hash));

    assert.equal((await ed.post(`${IA}/extractions/${ex.id}/propose`, {})).status, 409, 'only once');
  });

  test('publication still needs the normal review by a second person', async () => {
    assert.equal((await people.kb_editor.client.post(`/api/v1/admin/versions/${v1Version.id}/submit`)).status, 200);
    const pub = await people.kb_publisher.client.post(`/api/v1/admin/versions/${v1Version.id}/publish`);
    assert.equal(pub.status, 200, JSON.stringify(pub.body));
    assert.equal(pub.body.data.version.status, 'published');
  });
});

describe('validation against the published version', () => {
  let v2;

  test('a rate-only increase within the threshold is ready, classed rate_only, with exact changes', async () => {
    const doc = await upload(people.kb_editor.client, await fixtureJson('synthetic-award-v2-rates'), { filename: 'v2.json' });
    v2 = await extract(doc.id);
    assert.equal(v2.status, 'ready', JSON.stringify(v2.issues));
    assert.equal(v2.comparison.changeClass, 'rate_only');
    assert.equal(v2.comparison.previousVersionId, v1Version.id);
    const l1 = v2.comparison.rateChanges.find((c) => c.key === 'min:level-1:hourly');
    assert.deepEqual([l1.from, l1.to, l1.changePercent], ['25.0000', '25.8750', '3.50']);
    const diff = await people.kb_editor.client.get(`${IA}/extractions/${v2.id}/diff`);
    assert.equal(diff.body.data.diff.summary.payComponents.changed, 4);
    assert.equal(diff.body.data.diff.summary.clauses.changed, 0);
  });

  test('a decrease is quarantined; release needs a note and records who released it', async () => {
    const doc = await fixtureJson('synthetic-award-v2-rates');
    doc.content.payComponents[1].amount = '25.90';
    doc.version.label = 'SYNTHETIC decreased';
    const ex = await extract((await upload(people.kb_editor.client, doc, { filename: 'decrease.json' })).id);
    assert.equal(ex.status, 'quarantined');
    assert.deepEqual(codes(ex), ['quarantine:rate_decreased']);
    assert.equal(ex.issueCounts.quarantine, 1);

    const ed = people.kb_editor.client;
    assert.equal((await ed.post(`${IA}/extractions/${ex.id}/propose`, {})).status, 409, 'quarantined content cannot be proposed');
    assert.equal((await ed.post(`${IA}/extractions/${ex.id}/release`, {})).status, 400);
    const rel = await ed.post(`${IA}/extractions/${ex.id}/release`, { note: 'SYNTHETIC: decrease confirmed against the source document.' });
    assert.equal(rel.status, 200);
    assert.equal(rel.body.data.status, 'ready');
    assert.equal(rel.body.data.releasedBy, people.kb_editor.user.id);
    const rej = await ed.post(`${IA}/extractions/${ex.id}/reject`, { note: 'SYNTHETIC: superseded by a corrected document.' });
    assert.equal(rej.body.data.status, 'rejected');
    assert.equal((await ed.post(`${IA}/extractions/${ex.id}/release`, { note: 'again' })).status, 409);
  });

  test('a structural change is classed structural', async () => {
    const doc = await fixtureJson('synthetic-award-v2-rates');
    doc.content.clauses.push({ key: '17', heading: 'SYNTHETIC new clause', body: 'SYNTHETIC new entitlement text.' });
    doc.version.label = 'SYNTHETIC structural';
    const ex = await extract((await upload(people.kb_editor.client, doc, { filename: 'structural.json' })).id);
    assert.equal(ex.status, 'ready');
    assert.equal(ex.comparison.changeClass, 'structural');
  });

  test('a proposal is refused once the published knowledgebase has changed since validation', async () => {
    // Publishing v2 from its extraction changes what is in effect from 2027-07-01 ...
    const ed = people.kb_editor.client;
    const prop = await ed.post(`${IA}/extractions/${v2.id}/propose`, {});
    assert.equal(prop.status, 201, JSON.stringify(prop.body));
    const vid = prop.body.data.version.id;
    await ed.post(`/api/v1/admin/versions/${vid}/submit`);
    assert.equal((await people.kb_publisher2.client.post(`/api/v1/admin/versions/${vid}/publish`)).status, 200);
    // ... so an extraction validated against v1 for the same date is stale.
    const doc = await fixtureJson('synthetic-award-v2-rates');
    doc.version.label = 'SYNTHETIC late duplicate';
    const stale = await upload(ed, doc, { filename: 'late.json' });
    const r = await ed.post(`${IA}/extractions`, { documentId: stale.id, parser: PARSER });
    const extractionId = r.body.data.id;
    // Validated against the version now in effect (v2): quarantined as not after the current one.
    await runWorker();
    const ex = (await ed.get(`${IA}/extractions/${extractionId}`)).body.data;
    assert.deepEqual(codes(ex), ['quarantine:not_after_current']);
    assert.equal(ex.comparison.previousVersionId, vid);
    assert.equal(ex.comparison.changeClass, 'identical');
    await ed.post(`${IA}/extractions/${extractionId}/release`, { note: 'SYNTHETIC: testing staleness' });
    // Now withdraw v2: the validation no longer matches what is in effect.
    assert.equal((await people.kb_publisher.client.post(`/api/v1/admin/versions/${vid}/withdraw`, { reason: 'SYNTHETIC test' })).status, 200);
    const refused = await ed.post(`${IA}/extractions/${extractionId}/propose`, {});
    assert.equal(refused.status, 409);
    assert.match(refused.body.error.message, /changed since this extraction was validated/);
  });
});

describe('failures are recorded once and not retried', () => {
  test('a document in another format fails with the parse problems', async () => {
    const ex = await extract((await upload(people.kb_editor.client, await fixtureJson('not-the-format'), { filename: 'nope.json' })).id);
    assert.equal(ex.status, 'failed');
    assert.deepEqual(codes(ex), ['error:parse_failed', 'error:parse_failed']);
    assert.match(ex.error, /not in the awardwise\.kb-content format/);
  });

  test('invalid content fails, keeping the instrument it claimed to be', async () => {
    const ex = await extract((await upload(people.kb_editor.client, await fixtureJson('invalid-content'), { filename: 'invalid.json' })).id);
    assert.equal(ex.status, 'failed');
    assert.deepEqual(codes(ex), ['error:content_invalid', 'error:content_invalid']);
    assert.equal(ex.instrument.code, 'SYN000101');
    assert.equal(ex.outputSha256, null);
    const [job] = await q("SELECT status, attempts FROM platform.jobs WHERE job_type = $1 AND payload->>'extractionId' = $2", [EXTRACT_JOB, ex.id]);
    assert.deepEqual(job, { status: 'succeeded', attempts: 1 });
  });

  test('corrupt or missing stored bytes are detected', async () => {
    const doc = await fixtureJson('synthetic-award-v1');
    doc.version.label = 'SYNTHETIC corrupt';
    const corrupt = await upload(people.kb_editor.client, doc, { filename: 'corrupt.json' });
    const [row] = await q('SELECT storage_key FROM kb.source_documents WHERE id = $1', [corrupt.id]);
    await writeFile(path.join(storageDir, row.storage_key), '{"tampered": true}');
    assert.deepEqual(codes(await extract(corrupt.id)), ['error:document_corrupt']);

    doc.version.label = 'SYNTHETIC missing';
    const missing = await upload(people.kb_editor.client, doc, { filename: 'missing.json' });
    const [m] = await q('SELECT storage_key FROM kb.source_documents WHERE id = $1', [missing.id]);
    await unlink(path.join(storageDir, m.storage_key));
    assert.deepEqual(codes(await extract(missing.id)), ['error:document_missing']);
  });
});

describe('a feed with a parser extracts every detected change', () => {
  test('retrieval → change → extraction, without anyone asking', async () => {
    const pub = people.kb_publisher.client;
    const doc = await fixtureJson('synthetic-award-v1');
    doc.instrument.code = 'SYN000200';
    server.serve('/synthetic-award.json', { body: JSON.stringify(doc), type: 'application/json' });
    const feed = (await pub.post(`${IA}/feeds`, {
      key: 'synthetic-award-json', name: 'SYNTHETIC award JSON', sourceId, connector: 'http_document',
      targetUrl: server.url('/synthetic-award.json'), parser: PARSER,
    })).body.data;
    assert.equal(feed.parser, PARSER);
    assert.equal((await pub.patch(`${IA}/feeds/${feed.id}`, { parser: 'nope' })).status, 400);

    await pub.post(`${IA}/feeds/${feed.id}/check`);
    await runWorker(3); // check → outbox → extraction
    const [change] = await q('SELECT * FROM ingest.changes WHERE feed_id = $1', [feed.id]);
    const exs = await q('SELECT * FROM ingest.extractions WHERE change_id = $1', [change.id]);
    assert.equal(exs.length, 1);
    assert.equal(exs[0].trigger, 'change');
    assert.equal(exs[0].requested_by, null);
    assert.equal(exs[0].document_id, change.new_document_id);
    assert.deepEqual(exs[0].issues.map((i) => i.code), ['instrument_unknown'], 'SYN000200 was not in the knowledgebase');
    // Published at once, unreviewed, creating the instrument (ADR-0022).
    assert.equal(exs[0].status, 'auto_published');
    assert.equal(exs[0].auto_publication.outcome, 'published_unreviewed');
    assert.equal(exs[0].auto_publication.instrumentCreated, true);

    // A feed without a parser: the subscriber runs and does nothing.
    assert.equal((await pub.patch(`${IA}/feeds/${feed.id}`, { parser: null })).body.data.parser, null);
    doc.version.label = 'SYNTHETIC changed';
    server.serve('/synthetic-award.json', { body: JSON.stringify(doc), type: 'application/json' });
    await pub.post(`${IA}/feeds/${feed.id}/check`);
    await runWorker(3);
    const changes = await q('SELECT id FROM ingest.changes WHERE feed_id = $1', [feed.id]);
    assert.equal(changes.length, 2);
    assert.equal((await q('SELECT count(*)::int AS n FROM ingest.extractions e JOIN ingest.changes c ON c.id = e.change_id WHERE c.feed_id = $1', [feed.id]))[0].n, 1);
    const skipped = await q("SELECT result FROM platform.jobs WHERE job_type = 'ingest.extract_change' ORDER BY created_at DESC LIMIT 1");
    assert.deepEqual(skipped[0].result, { skipped: 'The feed has no parser.' });
  });
});

describe('FWC MAPD award bundle (against a local stand-in, not the real API)', () => {
  test('one feed retrieves all six operations, paced, and the reader drafts the latest year', async () => {
    const pub = people.kb_publisher.client;
    // Serve each operation from the SYNTHETIC parser fixture's rows.
    const bundlePath = fileURLToPath(new URL('../fixtures/parsers/fwc_mapd_award/synthetic-award-latest-year.input.json', import.meta.url));
    const bundle = JSON.parse(await readFile(bundlePath, 'utf8'));
    const base = '/mapd/api/v1/awards/SYN000001';
    for (const part of bundle.parts) {
      const rows = part.document.pages.flatMap((pg) => pg.body.results);
      server.route(part.name === 'award' ? base : `${base}/${part.name}`, (req, res) => {
        const url = new URL(req.url, 'http://x');
        const page = Number(url.searchParams.get('page'));
        const limit = Number(url.searchParams.get('limit'));
        const count = Math.max(1, Math.ceil(rows.length / limit));
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({
          _meta: { current_page: page, page_count: count, limit, result_count: rows.length, has_more_results: page < count, has_previous_results: page > 1 },
          results: rows.slice((page - 1) * limit, page * limit),
          _links: [],
        }));
      });
    }

    const bad = await pub.post(`${IA}/feeds`, {
      key: 'mapd-award-bad', name: 'SYNTHETIC MAPD award', sourceId, connector: 'fwc_mapd_award', targetUrl: server.url(`${base}/classifications`),
    });
    assert.equal(bad.status, 400, 'an award feed targets the award itself, not one of its operations');
    const feed = (await pub.post(`${IA}/feeds`, {
      key: 'mapd-award-syn000001', name: 'SYNTHETIC MAPD award', sourceId, connector: 'fwc_mapd_award',
      targetUrl: server.url(base), parser: 'fwc_mapd_award',
    })).body.data;
    assert.equal(feed.connector, 'fwc_mapd_award');

    const from = server.requests.length;
    await pub.post(`${IA}/feeds/${feed.id}/check`);
    await runWorker(3); // check → outbox → extraction

    const sent = server.requests.slice(from).filter((r) => r.url.startsWith(base));
    assert.deepEqual(sent.map((r) => new URL(r.url, 'http://x').pathname.slice(base.length) || '/'),
      ['/', '/classifications', '/pay-rates', '/wage-allowances', '/expense-allowances', '/penalties']);
    assert.ok(sent.every((r) => r.headers['ocp-apim-subscription-key'] === 'test-subscription-key-not-real'));

    const [run] = await q('SELECT * FROM ingest.runs WHERE feed_id = $1', [feed.id]);
    assert.equal(run.outcome, 'new_document');
    const rows = await q('SELECT started_at FROM ingest.retrievals WHERE run_id = $1 ORDER BY id', [run.id]);
    assert.equal(rows.length, 6, 'one retrieval per page');
    for (let i = 1; i < rows.length; i++) {
      assert.ok(rows[i].started_at - rows[i - 1].started_at >= 55, `request ${i + 1} was paced (${rows[i].started_at - rows[i - 1].started_at} ms)`);
    }

    const [doc] = await q('SELECT * FROM kb.source_documents WHERE id = $1', [run.document_id]);
    const stored = JSON.parse(await readFile(path.join(storageDir, doc.storage_key), 'utf8'));
    assert.equal(stored.format, 'awardwise.mapd-award-bundle/1');
    assert.deepEqual(stored.parts.map((p) => p.name), ['award', 'classifications', 'pay-rates', 'wage-allowances', 'expense-allowances', 'penalties']);

    const [ex] = await q('SELECT * FROM ingest.extractions WHERE document_id = $1', [run.document_id]);
    assert.equal(ex.parser, 'fwc_mapd_award');
    assert.equal(ex.status, 'auto_published', JSON.stringify(ex.auto_publication ?? ex.issues));
    assert.deepEqual(ex.issues.map((i) => i.code).filter((c) => c === 'instrument_unknown'), ['instrument_unknown'], 'SYN000001 was not in the knowledgebase');
    assert.equal(ex.instrument_code, 'SYN000001');
    assert.equal(ex.output.version.effectiveFrom, '2026-07-01');
    const components = ex.output.content.payComponents;
    assert.equal(components.filter((c) => c.rate_basis === 'as_stated').length, 2);
    assert.ok(components.every((c) => c.rate_basis !== 'as_stated' || c.conditions_text));
    assert.equal(components.find((c) => c.component_key === 'fwc:penalty:3:br112026').effective_from, '2026-12-01');

    // Published unreviewed. MAPD does not state the commencement basis: it stays unknown until a reviewer sets it.
    const [inst] = await q('SELECT * FROM kb.instruments WHERE code = $1', ['SYN000001']);
    assert.equal(inst.title, 'SYNTHETIC Widget Industry Award 2020');
    assert.equal(inst.source_id, sourceId);
    const [v] = await q('SELECT * FROM kb.instrument_versions WHERE id = $1', [ex.proposed_version_id]);
    assert.deepEqual([v.status, v.review_status, v.commencement_basis, v.version_label], ['published', 'unreviewed', null, 'FWC MAPD 2026']);
    assert.equal((await q('SELECT count(*)::int AS n FROM kb.pay_components WHERE instrument_version_id = $1', [v.id]))[0].n, components.length);
    const missing = await pub.post(`/api/v1/admin/versions/${v.id}/review`, {});
    assert.equal(missing.status, 400);
    assert.match(JSON.stringify(missing.body), /commencementBasis/);
    const reviewed = await pub.post(`/api/v1/admin/versions/${v.id}/review`, { commencementBasis: 'first_full_pay_period_on_or_after', note: 'SYNTHETIC: checked' });
    assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
    assert.deepEqual([reviewed.body.data.version.reviewStatus, reviewed.body.data.version.commencementBasis], ['reviewed', 'first_full_pay_period_on_or_after']);
  });
});
