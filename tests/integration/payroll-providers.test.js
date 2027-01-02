/**
 * Payroll providers (ADR-0037), end to end against a SYNTHETIC stand-in
 * provider on a loopback port: choosing a provider, signing in to it (OAuth
 * with PKCE), tokens kept encrypted and refreshed, syncs in the worker that
 * keep every response and put the rows through the CSV checks, and what
 * fails safely.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createLogger } from '#platform/logger.js';
import { createWorker } from '#platform/worker-runtime.js';
import { buildRegistry, defaultModules } from '../../apps/worker/src/registry.js';
import { appPool, ownerPool, resetTestDatabase } from '../helpers/db.js';
import { startApi } from '../helpers/api.js';
import { STAND_IN_CLIENT, startStandInPayroll } from '../helpers/stand-in-payroll.js';

let pool;
let owner;
let api;
let provider;
let worker;
let orgId;
let otherOrgId;
const people = {};
const O = (id = orgId) => `/api/v1/organisations/${id}`;
const PR = (id = orgId) => `${O(id)}/payroll`;
const q = async (sql, params) => (await owner.query(sql, params)).rows;
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function person(label) {
  const client = api.client();
  const email = `${label}-${randomUUID().slice(0, 8)}@example.test`;
  const user = await client.register(email, `Synthetic ${label}`);
  return { client, user, email };
}

async function runWorker() {
  for (let i = 0; i < 20; i++) {
    await owner.query("UPDATE platform.jobs SET run_at = now() WHERE status = 'pending'");
    const started = await worker.tick();
    await worker.drain();
    const busy = (await q("SELECT count(*)::int AS n FROM platform.jobs WHERE status IN ('pending', 'running') AND queue = 'default'"))[0].n;
    if (!started && !busy) return;
  }
  throw new Error('the worker did not settle');
}

/** SYNTHETIC pay run as the stand-in serves it. */
function servePayRun(id, { amount = '190.00', updatedAt = '2026-08-12T00:00:00Z', extraLine = null } = {}) {
  const run = { id, periodStart: '2026-08-03', periodEnd: '2026-08-09', paymentDate: '2026-08-12', updatedAt };
  provider.state.payRuns = [...provider.state.payRuns.filter((r) => r.id !== id), run];
  provider.state.details.set(id, {
    payRun: run,
    lines: [
      { id: `${id}-1`, employeeId: 'W1', employeeName: 'SYNTHETIC Maker', payCode: 'ORD', payCodeName: 'Ordinary Time', units: '7.6', rate: '25.00', amount },
      { id: `${id}-2`, employeeId: 'W1', employeeName: 'SYNTHETIC Maker', payCode: 'SUPER', payCodeName: 'Superannuation', amount: '23.10' },
      { id: `${id}-3`, employeeId: 'X9', employeeName: 'SYNTHETIC Stranger', payCode: 'ORD', payCodeName: 'Ordinary Time', units: '4', rate: '25.00', amount: '100.00' },
      ...(extraLine ? [extraLine] : []),
    ],
    timesheets: [
      { id: `${id}-t1`, employeeId: 'W1', employeeName: 'SYNTHETIC Maker', start: '2026-08-05T09:00', end: '2026-08-05T17:00', breaks: [{ start: '2026-08-05T12:00', end: '2026-08-05T12:30' }] },
    ],
  });
}

/** Sign in to the stand-in as the browser would: follow the address to it, and back. */
async function signIn(client, connectionId, org = orgId) {
  const start = await client.post(`${PR(org)}/connections/${connectionId}/authorise`);
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const res = await fetch(start.body.data.url, { redirect: 'manual' });
  assert.equal(res.status, 302);
  const back = new URL(res.headers.get('location'));
  return { url: new URL(start.body.data.url), back, code: back.searchParams.get('code'), state: back.searchParams.get('state') };
}

async function newConnection(client, label) {
  const r = await client.post(`${PR()}/connections`, { provider: 'stand_in', label });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.data;
}

before(async () => {
  await resetTestDatabase();
  pool = appPool(6);
  owner = ownerPool();
  provider = await startStandInPayroll();
  api = await startApi(pool, {
    PUBLIC_BASE_URL: 'https://app.example.test',
    PAYROLL_STAND_IN_URL: provider.url, PAYROLL_STAND_IN_CLIENT_ID: STAND_IN_CLIENT.id, PAYROLL_STAND_IN_CLIENT_SECRET: STAND_IN_CLIENT.secret,
  });
  const { handlers, subscriptions } = buildRegistry(defaultModules({ config: { ...api.config, MAIL_DRIVER: 'disabled' }, version: 'test' }));
  worker = createWorker({ pool, logger: createLogger({ level: 'silent' }), handlers, subscriptions, workerId: 'payroll-providers', queues: ['default'], concurrency: 1 });
  for (const label of ['owner', 'payroll', 'auditor', 'other']) people[label] = await person(label);
  const own = people.owner.client;
  orgId = (await own.post('/api/v1/organisations', { legalName: 'SYNTHETIC Provider Widgets Pty Ltd' })).body.data.id;
  for (const [p, role] of [[people.payroll, 'payroll_officer'], [people.auditor, 'auditor']]) {
    assert.equal((await own.post(`${O()}/members`, { email: p.email, role })).status, 201);
  }
  const csv = ['employeeNumber,givenName,familyName,employmentType,startDate', 'W1,Synthetic,Maker,full_time,2026-01-01'].join('\n');
  assert.equal((await own.post(`${O()}/employees/import`, { csv })).status, 201);
  otherOrgId = (await people.other.client.post('/api/v1/organisations', { legalName: 'SYNTHETIC Other Pty Ltd' })).body.data.id;
});

after(async () => {
  await api.stop();
  await provider.stop();
  await pool.end();
  await owner.end();
});

describe('choosing a provider', () => {
  test('every provider is listed; those not built or not set up cannot be chosen, and say why', async () => {
    const { providers } = (await people.payroll.client.get(`${PR()}/providers`)).body.data;
    const by = Object.fromEntries(providers.map((p) => [p.provider, p]));
    assert.deepEqual(providers.map((p) => p.provider), ['csv', 'stand_in', 'employment_hero', 'xero', 'myob', 'deputy']);
    assert.equal(by.csv.availability, 'available');
    assert.equal(by.stand_in.availability, 'available');
    assert.equal(by.stand_in.connect, 'sign_in');
    for (const key of ['employment_hero', 'xero', 'myob', 'deputy']) {
      assert.equal(by[key].availability, 'not_built', key);
      assert.match(by[key].reason, /only after testing it against the provider's live system/);
      const r = await people.payroll.client.post(`${PR()}/connections`, { provider: key, label: `SYNTHETIC ${key}` });
      assert.equal(r.status, 400, key);
      assert.match(r.body.error.details[0].message, /only after testing/);
    }
    assert.equal((await people.payroll.client.post(`${PR()}/connections`, { provider: 'nonsense', label: 'x' })).status, 400);
  });

  test('without the stand-in set up, it is not offered at all', async () => {
    const plain = await startApi(pool);
    try {
      const c = plain.client();
      c.cookie = people.payroll.client.cookie;
      const list = (await c.get(`${PR()}/providers`)).body.data.providers.map((p) => p.provider);
      assert.deepEqual(list, ['csv', 'employment_hero', 'xero', 'myob', 'deputy']);
    } finally {
      await plain.stop();
    }
  });
});

describe('signing in and syncing', () => {
  let conn;

  test('a new provider connection is not signed in and cannot sync yet', async () => {
    conn = await newConnection(people.payroll.client, 'SYNTHETIC provider');
    assert.deepEqual(conn.authorisation, { signedIn: false, providerAccount: null, authorisedBy: null, authorisedAt: null, refreshedAt: null });
    assert.equal(conn.capabilities, null, 'the provider is asked once someone has signed in');
    assert.equal((await people.payroll.client.post(`${PR()}/connections/${conn.id}/sync`)).status, 409);
    assert.equal((await people.payroll.client.post(`${PR()}/connections/${conn.id}/imports`, { kind: 'pay_lines', csv: 'a\n1' })).status, 409, 'a provider connection takes no files');
  });

  test('signing in uses PKCE and a state naming the organisation; the tokens are stored encrypted', async () => {
    const { url, back, code, state } = await signIn(people.payroll.client, conn.id);
    assert.equal(url.origin, provider.url);
    assert.equal(url.searchParams.get('client_id'), STAND_IN_CLIENT.id);
    assert.equal(url.searchParams.get('redirect_uri'), 'https://app.example.test/portal/');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.match(url.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
    assert.ok(state.startsWith(`${orgId}.`));
    assert.equal(back.origin + back.pathname, 'https://app.example.test/portal/');
    const [stored] = await q('SELECT state_hash, code_verifier_ciphertext FROM payroll.oauth_states');
    assert.equal(stored.state_hash.toString('hex'), sha256(state), 'only the hash of the state is kept');

    const done = await people.payroll.client.post(`${PR()}/oauth/complete`, { code, state });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.data.connection.authorisation.signedIn, true);
    assert.equal(done.body.data.connection.authorisation.providerAccount, 'SYNTHETIC Widgets (provider)');
    assert.equal(done.body.data.connection.authorisation.authorisedBy, people.payroll.user.id);
    assert.deepEqual(provider.state.grants, ['authorization_code']);
    assert.equal((await q('SELECT count(*)::int AS n FROM payroll.oauth_states'))[0].n, 0, 'a state works once');

    // Neither token appears anywhere in the database in the clear.
    const tokens = [...provider.state.access.keys(), ...provider.state.refresh.keys()];
    const dump = JSON.stringify(await q(`SELECT (SELECT json_agg(t) FROM payroll.provider_tokens t) AS tokens, (SELECT json_agg(j) FROM platform.jobs j) AS jobs,
      (SELECT json_agg(a) FROM audit.events a) AS audit, (SELECT json_agg(r) FROM audit.row_changes r) AS history`));
    for (const t of tokens) assert.ok(!dump.includes(t));
    const [row] = await q('SELECT access_token_ciphertext, refresh_token_ciphertext, key_id FROM payroll.provider_tokens');
    for (const t of tokens) assert.ok(!row.access_token_ciphertext.includes(Buffer.from(t)) && !row.refresh_token_ciphertext.includes(Buffer.from(t)));
    assert.equal((await q("SELECT count(*)::int AS n FROM audit.events WHERE action = 'payroll.connection.signed_in'"))[0].n, 1);
  });

  test('the first sync reads pay runs into the canonical model, keeping every response exactly', async () => {
    servePayRun('PR-1');
    await runWorker();
    const runs = (await people.payroll.client.get(`${PR()}/sync-runs?connectionId=${conn.id}`)).body.data;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].kind, 'provider_sync');
    assert.equal(runs[0].status, 'succeeded', JSON.stringify(runs[0]));
    assert.equal(runs[0].requestedBy, people.payroll.user.id);
    assert.equal(runs[0].counts.payRuns, 1);
    const detail = (await people.payroll.client.get(`${PR()}/sync-runs/${runs[0].id}`)).body.data;
    assert.deepEqual(detail.payloads.map((p) => p.source), ['GET /api/pay-runs', 'GET /api/pay-runs', 'GET /api/pay-runs/PR-1']);
    // The pay run's response, byte for byte.
    const res = await fetch(`${api.baseUrl}${PR()}/sync-runs/${runs[0].id}/payloads/2`, { headers: { cookie: people.payroll.client.cookie } });
    assert.deepEqual(JSON.parse(await res.text()), provider.state.details.get('PR-1'));

    const c = (await people.payroll.client.get(`${PR()}/connections/${conn.id}`)).body.data;
    assert.equal(c.capabilities.pay_lines.available, true);
    assert.equal(c.capabilities.pay_lines.how, 'api');
    const [payRun] = (await people.payroll.client.get(`${PR()}/pay-runs?connectionId=${conn.id}`)).body.data;
    assert.equal(payRun.externalId, 'PR-1');
    const lines = await q("SELECT external_employee_id, pay_code, amount::text, raw_ref FROM payroll.pay_lines WHERE sync_run_id = $1 ORDER BY raw_ref", [runs[0].id]);
    assert.deepEqual(lines.map((l) => [l.external_employee_id, l.pay_code, l.amount, l.raw_ref]),
      [['W1', 'ORD', '190.00', 'line PR-1-1'], ['W1', 'SUPER', '23.10', 'line PR-1-2'], ['X9', 'ORD', '100.00', 'line PR-1-3']]);
    const shifts = await q('SELECT starts_at::text, ends_at::text, breaks, raw_ref FROM payroll.timesheet_entries WHERE sync_run_id = $1', [runs[0].id]);
    assert.deepEqual(shifts, [{ starts_at: '2026-08-05 09:00:00', ends_at: '2026-08-05 17:00:00', breaks: [{ start: '2026-08-05T12:00', end: '2026-08-05T12:30' }], raw_ref: 'timesheet PR-1-t1' }]);
    // New pay codes are flagged, never guessed; W1 matches by employee number, X9 waits for a person.
    const codes = (await people.payroll.client.get(`${PR()}/connections/${conn.id}/pay-codes`)).body.data;
    assert.deepEqual(codes.map((x) => [x.code, x.status]).sort(), [['ORD', 'unmapped'], ['SUPER', 'unmapped']]);
    const matches = (await people.payroll.client.get(`${PR()}/connections/${conn.id}/employees`)).body.data;
    assert.deepEqual(matches.map((m) => [m.externalId, Boolean(m.employmentId)]).sort(), [['W1', true], ['X9', false]]);
  });

  test('a later sync reads only new or changed pay runs; a changed one replaces the earlier rows, which stay', async () => {
    // A second request within the minute is the same queued sync.
    const again = await people.payroll.client.post(`${PR()}/connections/${conn.id}/sync`);
    assert.deepEqual([again.status, again.body.data.queued], [202, false]);
    await owner.query("UPDATE platform.jobs SET idempotency_key = idempotency_key || '-' || id WHERE job_type = 'payroll.provider_sync' AND idempotency_key NOT LIKE '%-%-%-%-%-%'");
    assert.equal((await people.payroll.client.post(`${PR()}/connections/${conn.id}/sync`)).status, 202);
    await runWorker();
    let runs = (await people.payroll.client.get(`${PR()}/sync-runs?connectionId=${conn.id}`)).body.data;
    assert.equal(runs[0].status, 'succeeded');
    assert.equal(runs[0].counts.payRuns, 0, 'nothing new');

    servePayRun('PR-1', { amount: '195.00', updatedAt: new Date(Date.now() + 60_000).toISOString() });
    await owner.query("UPDATE platform.jobs SET idempotency_key = idempotency_key || '-' || id WHERE job_type = 'payroll.provider_sync' AND idempotency_key NOT LIKE '%-%-%-%-%-%'");
    await people.payroll.client.post(`${PR()}/connections/${conn.id}/sync`);
    await runWorker();
    runs = (await people.payroll.client.get(`${PR()}/sync-runs?connectionId=${conn.id}`)).body.data;
    assert.equal(runs[0].counts.payRuns, 1);
    assert.equal(runs[0].counts.pay_lines.payRunsReplaced, 1);
    const [pr] = await q('SELECT lines_sync_run_id, timesheets_sync_run_id FROM payroll.pay_runs WHERE connection_id = $1', [conn.id]);
    assert.equal(pr.lines_sync_run_id, runs[0].id);
    assert.equal(pr.timesheets_sync_run_id, runs[0].id);
    assert.equal((await q("SELECT count(*)::int AS n FROM payroll.pay_lines WHERE pay_code = 'ORD' AND external_employee_id = 'W1'"))[0].n, 2, 'the earlier rows are kept');
  });

  test('an access token about to expire is refreshed first, and the new one kept', async () => {
    const [before] = await q('SELECT access_token_ciphertext FROM payroll.provider_tokens WHERE connection_id = $1', [conn.id]);
    // As a person would (the token guard stamps who); here, the one who signed in.
    const oc = await owner.connect();
    try {
      await oc.query('BEGIN');
      await oc.query("SELECT set_config('app.user_id', $1, true)", [people.payroll.user.id]);
      await oc.query("UPDATE payroll.provider_tokens SET access_expires_at = now() + interval '10 seconds' WHERE connection_id = $1", [conn.id]);
      await oc.query('COMMIT');
    } finally {
      oc.release();
    }
    provider.expireAccessTokens();
    await owner.query("UPDATE platform.jobs SET idempotency_key = idempotency_key || '-' || id WHERE job_type = 'payroll.provider_sync' AND idempotency_key NOT LIKE '%-%-%-%-%-%'");
    await people.payroll.client.post(`${PR()}/connections/${conn.id}/sync`);
    await runWorker();
    assert.deepEqual(provider.state.grants.slice(-1), ['refresh_token']);
    const runs = (await people.payroll.client.get(`${PR()}/sync-runs?connectionId=${conn.id}`)).body.data;
    assert.equal(runs[0].status, 'succeeded', JSON.stringify(runs[0]));
    const [afterRow] = await q('SELECT access_token_ciphertext, refreshed_at FROM payroll.provider_tokens WHERE connection_id = $1', [conn.id]);
    assert.ok(!afterRow.access_token_ciphertext.equals(before.access_token_ciphertext));
    assert.ok(afterRow.refreshed_at);
  });

  test('data with a problem fails the whole sync; nothing is imported, and what was sent is kept', async () => {
    servePayRun('PR-2', { extraLine: { id: 'PR-2-bad', employeeId: 'W1', payCode: 'ORD', amount: '12.345' } });
    provider.state.details.get('PR-2').payRun.id = 'PR-2';
    await owner.query("UPDATE platform.jobs SET idempotency_key = idempotency_key || '-' || id WHERE job_type = 'payroll.provider_sync' AND idempotency_key NOT LIKE '%-%-%-%-%-%'");
    await people.payroll.client.post(`${PR()}/connections/${conn.id}/sync`);
    await runWorker();
    const [run] = (await people.payroll.client.get(`${PR()}/sync-runs?connectionId=${conn.id}`)).body.data;
    assert.equal(run.status, 'failed');
    assert.match(run.error, /nothing was imported/);
    assert.deepEqual(run.problems.map((p) => [p.kind, p.ref, p.field]), [['pay_lines', 'line PR-2-bad', 'amount']]);
    assert.equal((await q("SELECT count(*)::int AS n FROM payroll.pay_runs WHERE external_id = 'PR-2'"))[0].n, 0);
    assert.ok((await q('SELECT count(*)::int AS n FROM payroll.raw_payloads WHERE sync_run_id = $1', [run.id]))[0].n > 0);
    provider.state.payRuns = provider.state.payRuns.filter((r) => r.id !== 'PR-2');
  });

  test('a provider that refuses, or redirects, fails the sync with a plain reason and nothing of its answer', async () => {
    for (const [setup, pattern] of [
      [() => { provider.state.failApiWith = 500; }, /answered 500: the provider had a problem/],
      [() => { provider.state.failApiWith = null; provider.state.redirectApi = true; }, /redirect \(302\), which is not followed/],
    ]) {
      setup();
      await owner.query("UPDATE platform.jobs SET idempotency_key = idempotency_key || '-' || id WHERE job_type = 'payroll.provider_sync' AND idempotency_key NOT LIKE '%-%-%-%-%-%'");
      await people.payroll.client.post(`${PR()}/connections/${conn.id}/sync`);
      await runWorker();
      const [run] = (await people.payroll.client.get(`${PR()}/sync-runs?connectionId=${conn.id}`)).body.data;
      assert.equal(run.status, 'failed');
      assert.match(run.error, pattern);
      assert.ok(!JSON.stringify(run).includes('SYNTHETIC-PROVIDER-ERROR-BODY'));
    }
    provider.state.redirectApi = false;
  });

  test('a sign-in state works once, only for its organisation and the person who started it, and not after 10 minutes', async () => {
    const a = await signIn(people.payroll.client, conn.id);
    // Row security: another member of the organisation does not even see it.
    const seen = await pool.connect();
    try {
      await seen.query('BEGIN');
      await seen.query("SELECT set_config('app.user_id', $1, true), set_config('app.organisation_id', $2, true)", [people.owner.user.id, orgId]);
      assert.equal((await seen.query('SELECT count(*)::int AS n FROM payroll.oauth_states')).rows[0].n, 0);
      await seen.query('ROLLBACK');
    } finally {
      seen.release();
    }
    // Another member of the organisation cannot finish it.
    assert.equal((await people.owner.client.post(`${PR()}/oauth/complete`, { code: a.code, state: a.state })).status, 400);
    // Nor in another organisation.
    assert.equal((await people.other.client.post(`${PR(otherOrgId)}/oauth/complete`, { code: a.code, state: a.state })).status, 400);
    // Expired.
    await owner.query("UPDATE payroll.oauth_states SET created_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute'");
    const late = await people.payroll.client.post(`${PR()}/oauth/complete`, { code: a.code, state: a.state });
    assert.equal(late.status, 400);
    assert.match(late.body.error.message, /expired or was already used/);
    // A state that never existed.
    assert.equal((await people.payroll.client.post(`${PR()}/oauth/complete`, { code: 'x', state: `${orgId}.${'A'.repeat(43)}` })).status, 400);
  });

  test('a code the provider refuses fails plainly and stores nothing', async () => {
    const before = (await q('SELECT access_token_ciphertext FROM payroll.provider_tokens WHERE connection_id = $1', [conn.id]))[0];
    const a = await signIn(people.payroll.client, conn.id);
    const r = await people.payroll.client.post(`${PR()}/oauth/complete`, { code: 'not-the-code', state: a.state });
    assert.equal(r.status, 502);
    assert.equal(r.body.error.code, 'provider_failed');
    assert.match(r.body.error.message, /did not issue tokens: it answered 400 \(invalid_grant\)/);
    assert.deepEqual((await q('SELECT access_token_ciphertext FROM payroll.provider_tokens WHERE connection_id = $1', [conn.id]))[0], before);
  });

  test('permissions: an auditor reads but cannot sign in or sync; the worker stops if the person lost the right', async () => {
    const aud = people.auditor.client;
    assert.equal((await aud.get(`${PR()}/connections/${conn.id}`)).status, 200);
    assert.equal((await aud.post(`${PR()}/connections/${conn.id}/authorise`)).status, 403);
    assert.equal((await aud.post(`${PR()}/connections/${conn.id}/sync`)).status, 403);
    assert.equal((await aud.post(`${PR()}/oauth/complete`, { code: 'x', state: 'y' })).status, 403);

    await owner.query("UPDATE platform.jobs SET idempotency_key = idempotency_key || '-' || id WHERE job_type = 'payroll.provider_sync' AND idempotency_key NOT LIKE '%-%-%-%-%-%'");
    await people.payroll.client.post(`${PR()}/connections/${conn.id}/sync`);
    const runsBefore = (await q('SELECT count(*)::int AS n FROM payroll.sync_runs WHERE connection_id = $1', [conn.id]))[0].n;
    await owner.query("UPDATE tenancy.memberships SET role_key = 'auditor' WHERE organisation_id = $1 AND user_id = $2", [orgId, people.payroll.user.id]);
    try {
      await runWorker();
      assert.equal((await q('SELECT count(*)::int AS n FROM payroll.sync_runs WHERE connection_id = $1', [conn.id]))[0].n, runsBefore, 'no sync ran');
      const [job] = await q("SELECT result FROM platform.jobs WHERE job_type = 'payroll.provider_sync' ORDER BY created_at DESC LIMIT 1");
      assert.match(job.result.skipped, /can no longer manage payroll/);
    } finally {
      await owner.query("UPDATE tenancy.memberships SET role_key = 'payroll_officer' WHERE organisation_id = $1 AND user_id = $2", [orgId, people.payroll.user.id]);
    }
  });

  test('another organisation sees none of it', async () => {
    const other = people.other.client;
    assert.equal((await other.get(`${PR()}/connections/${conn.id}`)).status, 404);
    assert.equal((await other.post(`${PR()}/connections/${conn.id}/sync`)).status, 404);
    assert.deepEqual((await other.get(`${PR(otherOrgId)}/connections`)).body.data, []);
  });

  test('disconnecting deletes the tokens at once; the history stays', async () => {
    assert.equal((await people.payroll.client.post(`${PR()}/connections/${conn.id}/disconnect`)).status, 200);
    assert.equal((await q('SELECT count(*)::int AS n FROM payroll.provider_tokens WHERE connection_id = $1', [conn.id]))[0].n, 0);
    assert.ok((await q('SELECT count(*)::int AS n FROM payroll.sync_runs WHERE connection_id = $1', [conn.id]))[0].n > 0);
    assert.equal((await people.payroll.client.post(`${PR()}/connections/${conn.id}/sync`)).status, 409);
    assert.equal((await people.payroll.client.post(`${PR()}/connections/${conn.id}/authorise`)).status, 409);
  });
});
