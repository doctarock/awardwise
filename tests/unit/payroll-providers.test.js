/**
 * Payroll providers (ADR-0037): the outbound request limits, the sign-in
 * state, and the provider list. No network: requests go to stub fetches.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProviderApi, MAX_RESPONSE_BYTES, ProviderRequestError, providerRequest } from '#payroll/providers/http.js';
import { authoriseUrl, newPkce, newState, organisationOfState } from '#payroll/providers/oauth.js';
import { providerFor, providerList } from '#payroll/providers/index.js';
import { loadConfig } from '#platform/config.js';
import { completeAuthorisation } from '#payroll/provider-sync.js';
import { dataKeys } from '#platform/encryption.js';

const ORG = '11111111-2222-4333-8444-555555555555';
const reply = (status, body, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

test('requests go only over https to the provider\'s own origin; loopback http only for the stand-in', async () => {
  const seen = [];
  const fetchImpl = async (url) => { seen.push(url); return reply(200, {}); };
  const opts = { origins: ['https://api.example.test'], timeoutMs: 1000, fetchImpl };
  await providerRequest('https://api.example.test/x', opts);
  await assert.rejects(providerRequest('https://evil.example.test/x', opts), /not an address of this provider/);
  await assert.rejects(providerRequest('http://api.example.test/x', { ...opts, origins: ['http://api.example.test'] }), /use https/);
  await assert.rejects(providerRequest('http://10.0.0.5/x', { ...opts, origins: ['http://10.0.0.5'], allowLoopbackHttp: true }), /use https/);
  await assert.rejects(providerRequest('https://user:pw@api.example.test/x', opts), /must not contain credentials/);
  await providerRequest('http://127.0.0.1:9/x', { ...opts, origins: ['http://127.0.0.1:9'], allowLoopbackHttp: true });
  assert.deepEqual(seen, ['https://api.example.test/x', 'http://127.0.0.1:9/x']);
});

test('a client path cannot leave the provider, and redirects are not followed', async () => {
  const fetchImpl = async (url, init) => {
    assert.equal(init.redirect, 'manual');
    return url.endsWith('/moved') ? reply(302, '', { location: 'https://elsewhere.test/' }) : reply(200, { ok: true });
  };
  const api = createProviderApi({ apiBase: 'https://api.example.test', accessToken: 'SYNTHETIC-TOKEN', timeoutMs: 1000, fetchImpl });
  await assert.rejects(api.getJson('//evil.example.test/x'), /single \//);
  await assert.rejects(api.getJson('https://evil.example.test/x'), /single \//);
  await assert.rejects(api.getJson('/moved'), /redirect \(302\), which is not followed/);
  const { json, ordinal } = await api.getJson('/fine?page=2');
  assert.deepEqual([json, ordinal], [{ ok: true }, 0]);
  assert.equal(api.received[0].source, 'GET /fine?page=2');
});

test('the token goes only in the header, and an error never repeats the provider\'s answer', async () => {
  let headers;
  const api = createProviderApi({
    apiBase: 'https://api.example.test', accessToken: 'SYNTHETIC-TOKEN', timeoutMs: 1000,
    fetchImpl: async (url, init) => { headers = init.headers; return reply(401, { secret: 'PROVIDER-BODY' }); },
  });
  const err = await api.getJson('/x').catch((e) => e);
  assert.ok(err instanceof ProviderRequestError);
  assert.equal(headers.authorization, 'Bearer SYNTHETIC-TOKEN');
  assert.match(err.message, /answered 401: the provider no longer accepts this connection's sign-in/);
  assert.ok(!err.message.includes('PROVIDER-BODY') && !err.message.includes('SYNTHETIC-TOKEN'));
  assert.equal(err.permanent, true);
});

test('responses are capped in size, and slow providers time out', async () => {
  const big = async () => new Response(new ReadableStream({
    start(c) { const chunk = new Uint8Array(1024 * 1024); for (let i = 0; i < 6; i++) c.enqueue(chunk); c.close(); },
  }), { status: 200 });
  await assert.rejects(providerRequest('https://api.example.test/x', { origins: ['https://api.example.test'], timeoutMs: 1000, fetchImpl: big }), new RegExp(`larger than ${MAX_RESPONSE_BYTES / 1024 / 1024} MB`));
  const slow = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))));
  // The timeout's timer does not hold the process open (a real request's socket does); this one does.
  const keepAlive = setTimeout(() => {}, 5000);
  try {
    await assert.rejects(providerRequest('https://api.example.test/x', { origins: ['https://api.example.test'], timeoutMs: 50, fetchImpl: slow }), /did not answer within/);
  } finally {
    clearTimeout(keepAlive);
  }
});

test('a sync makes a bounded number of requests', async () => {
  const api = createProviderApi({ apiBase: 'https://api.example.test', accessToken: 't', timeoutMs: 1000, maxRequests: 2, fetchImpl: async () => reply(200, {}) });
  await api.getJson('/a');
  await api.getJson('/b');
  await assert.rejects(api.getJson('/c'), /at most 2 requests/);
});

test('the sign-in state names its organisation and is otherwise random; the address carries PKCE', () => {
  const a = newState(ORG);
  const b = newState(ORG);
  assert.notEqual(a.state, b.state);
  assert.equal(organisationOfState(a.state), ORG);
  for (const bad of ['', 'x', `${ORG}.short`, `not-a-uuid.${'A'.repeat(43)}`, `${ORG}.${'A'.repeat(43)}x`]) assert.equal(organisationOfState(bad), null, bad);
  const { verifier, challenge } = newPkce();
  assert.ok(verifier.length >= 43 && verifier.length <= 128, 'RFC 7636 length');
  const url = new URL(authoriseUrl({ authorizeUrl: 'https://id.example.test/authorize?x=1', clientId: 'c', scopes: ['a', 'b'] }, { redirectUri: 'https://app.test/portal/', state: a.state, challenge }));
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    x: '1', response_type: 'code', client_id: 'c', redirect_uri: 'https://app.test/portal/', scope: 'a b', state: a.state, code_challenge: challenge, code_challenge_method: 'S256',
  });
});

test('providers: all listed; the stand-in only when set up and never in production', () => {
  const base = { DATABASE_URL: 'postgres://u:p@localhost/x_test', NODE_ENV: 'test' };
  const plain = loadConfig(base);
  assert.deepEqual(providerList(plain).map((p) => [p.provider, p.availability]),
    [['employment_hero', 'not_built'], ['xero', 'not_built'], ['myob', 'not_built'], ['deputy', 'not_built']]);
  assert.equal(providerFor('xero', plain), null);
  const withStandIn = loadConfig({ ...base, PAYROLL_STAND_IN_URL: 'http://127.0.0.1:9', PAYROLL_STAND_IN_CLIENT_ID: 'c', PAYROLL_STAND_IN_CLIENT_SECRET: 's' });
  assert.equal(providerList(withStandIn)[0].availability, 'available');
  assert.ok(providerFor('stand_in', withStandIn));
  assert.throws(() => loadConfig({ ...base, PAYROLL_STAND_IN_URL: 'http://127.0.0.1:9' }), /PAYROLL_STAND_IN_CLIENT_ID and PAYROLL_STAND_IN_CLIENT_SECRET/);
  assert.throws(() => loadConfig({ ...base, PAYROLL_STAND_IN_URL: 'https://payroll.example.com', PAYROLL_STAND_IN_CLIENT_ID: 'c', PAYROLL_STAND_IN_CLIENT_SECRET: 's' }), /loopback or a private address/);
  assert.throws(() => loadConfig({ ...base, NODE_ENV: 'production', PAYROLL_STAND_IN_URL: 'http://127.0.0.1:9', PAYROLL_STAND_IN_CLIENT_ID: 'c', PAYROLL_STAND_IN_CLIENT_SECRET: 's' }), /PAYROLL_STAND_IN_URL must not be set when NODE_ENV=production/);
});

test('a sign-in state started by someone else is refused even if the database returned it', async () => {
  const queries = [];
  const c = { query: async (sql) => { queries.push(sql); return { rows: [{ id: 'x', user_id: 'someone-else', expires_at: new Date(Date.now() + 60_000), connection_id: 'c' }] }; } };
  const keys = dataKeys({ DATA_ENCRYPTION_KEY: Buffer.alloc(32, 4).toString('base64') });
  const { state } = newState(ORG);
  await assert.rejects(completeAuthorisation(c, ORG, { code: 'x', state }, { config: {}, keys, userId: 'me' }), /expired or was already used/);
  assert.equal(queries.length, 1, 'nothing after the claim');
});
