/**
 * Start the real API app on an ephemeral port and drive it over HTTP.
 */
import { createServer } from 'node:http';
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
  const config = loadConfig({
    DATABASE_URL: testUrls().appUrl, NODE_ENV: 'test', PASSWORD_SCRYPT_N: '1024', RATE_LIMIT_MAX: '100000',
    MFA_ENCRYPTION_KEY: TEST_MFA_KEY, MFA_REQUIRE_STAFF: 'false', DATA_ENCRYPTION_KEY: TEST_DATA_KEY, ...env,
  });
  const app = await createApp({ config, logger: createLogger({ level: 'silent' }), pool, expectedSchemaVersion: 1, version: 'test' });
  const server = createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    app,
    baseUrl,
    config,
    client: () => new ApiClient(baseUrl),
    async stop() {
      await app.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

/** Minimal cookie-jar client that remembers the session cookie and CSRF token. */
export class ApiClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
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

  async register(email, displayName = 'Synthetic User', password = 'synthetic-password-123') {
    const r = await this.post('/api/v1/identity/register', { email, password, displayName });
    if (r.status !== 201) throw new Error(`register failed: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.data.user;
  }
}
