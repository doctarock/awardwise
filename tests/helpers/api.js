/**
 * Start the real API app on an ephemeral port and drive it over HTTP.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { loadConfig } from '#platform/config.js';
import { createLogger } from '#platform/logger.js';
import { createApp } from '../../apps/api/src/app.js';
import { testUrls } from './db.js';

/** SYNTHETIC: a fixed test-only key for authenticator secrets. */
export const TEST_MFA_KEY = Buffer.alloc(32, 7).toString('base64');
/** SYNTHETIC: a fixed test-only key for stored data (payroll uploads). */
export const TEST_DATA_KEY = Buffer.alloc(32, 9).toString('base64');

export async function startApi(pool, env = {}) {
  // Most suites sign staff in with a password only; the two-step suite turns the staff requirement on.
  // Signing up needs email (ADR-0036); the API itself sends none, so the file driver's folder stays empty.
  const config = loadConfig({
    DATABASE_URL: testUrls().appUrl, NODE_ENV: 'test', PASSWORD_SCRYPT_N: '1024', RATE_LIMIT_MAX: '100000',
    MFA_ENCRYPTION_KEY: TEST_MFA_KEY, MFA_REQUIRE_STAFF: 'false', DATA_ENCRYPTION_KEY: TEST_DATA_KEY,
    MAIL_DRIVER: 'file', MAIL_FROM: 'AwardWise <no-reply@example.test>', MAIL_FILE_PATH: path.join(tmpdir(), 'awardwise-test-mail'), ...env,
  });
  const app = await createApp({ config, logger: createLogger({ level: 'silent' }), pool, expectedSchemaVersion: 1, version: 'test' });
  const server = createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  // The schema owner's connection to the same database, for minting registration links.
  const ownerUrl = new URL(testUrls().ownerUrl);
  ownerUrl.pathname = new URL(config.DATABASE_URL).pathname;
  return {
    app,
    baseUrl,
    config,
    client: () => new ApiClient(baseUrl, ownerUrl.href),
    async stop() {
      await app.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

/** Minimal cookie-jar client that remembers the session cookie and CSRF token. */
export class ApiClient {
  constructor(baseUrl, ownerUrl = testUrls().ownerUrl) {
    this.baseUrl = baseUrl;
    this.ownerUrl = ownerUrl;
    this.cookie = null;
    this.csrf = null;
  }

  async request(method, path, body, { headers = {}, csrf = true } = {}) {
    const h = { accept: 'application/json', ...headers };
    if (body !== undefined) h['content-type'] = 'application/json';
    if (this.cookie) h.cookie = this.cookie;
    if (csrf && this.csrf && method !== 'GET') h['x-csrf-token'] = this.csrf;
    const res = await fetch(this.baseUrl + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const pair = setCookie.split(';')[0];
      this.cookie = pair.endsWith('=') ? null : pair;
    }
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (json?.data?.csrfToken) this.csrf = json.data.csrfToken;
    return { status: res.status, body: json, headers: res.headers };
  }

  get(path, opts) { return this.request('GET', path, undefined, opts); }
  post(path, body, opts) { return this.request('POST', path, body ?? {}, opts); }
  patch(path, body, opts) { return this.request('PATCH', path, body, opts); }
  delete(path, opts) { return this.request('DELETE', path, undefined, opts); }

  /**
   * Sign up and open the link, as a person would (ADR-0036). The link's token
   * is minted here instead of by the email sender, which the notification
   * tests cover; opening it goes through the API.
   */
  async register(email, displayName = 'Synthetic User', password = 'synthetic-password-123') {
    const r = await this.post('/api/v1/identity/register', { email, password, displayName });
    if (r.status !== 202) throw new Error(`register failed: ${r.status} ${JSON.stringify(r.body)}`);
    const token = await mintRegistrationToken(email, this.ownerUrl);
    const done = await this.post('/api/v1/identity/register/complete', { token });
    if (done.status !== 201) throw new Error(`register failed: ${done.status} ${JSON.stringify(done.body)}`);
    return done.body.data.user;
  }
}

const ownerPools = new Map();
/** SYNTHETIC: give the newest pending registration for `email` a link token, and return it. */
export async function mintRegistrationToken(email, ownerUrl = testUrls().ownerUrl) {
  if (!ownerPools.has(ownerUrl)) ownerPools.set(ownerUrl, new pg.Pool({ connectionString: ownerUrl, max: 1, allowExitOnIdle: true }));
  const token = randomBytes(32).toString('base64url');
  const { rowCount } = await ownerPools.get(ownerUrl).query(
    `UPDATE identity.registrations SET token_hash = $2
      WHERE id = (SELECT id FROM identity.registrations WHERE email = lower($1) ORDER BY created_at DESC LIMIT 1)`,
    [email, createHash('sha256').update(token).digest()],
  );
  if (rowCount !== 1) throw new Error(`no pending registration for ${email}`);
  return token;
}
