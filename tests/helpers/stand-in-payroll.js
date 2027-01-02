/**
 * SYNTHETIC: a stand-in payroll provider on a loopback port (ADR-0037), with
 * the API that packages/payroll/src/providers/stand-in.js reads. It checks
 * what a real provider would: the client's credentials, the redirect URI, the
 * PKCE verifier, single-use codes, and bearer tokens, which it can rotate or
 * expire. Tests change `state` to change what it serves.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

export const STAND_IN_CLIENT = { id: 'synthetic-client', secret: 'synthetic-client-secret-0123456789' };

export async function startStandInPayroll() {
  const state = {
    organisation: { id: 'SYN-ORG-1', name: 'SYNTHETIC Widgets (provider)' },
    payRuns: [],
    details: new Map(),
    codes: new Map(),
    access: new Map(),
    refresh: new Map(),
    tokenLifetimeSeconds: 1800,
    grants: [],
    requests: [],
    failApiWith: null,
    redirectApi: false,
  };
  const token = () => randomBytes(24).toString('base64url');
  const issue = () => {
    const access = token();
    const refresh = token();
    state.access.set(access, true);
    state.refresh.set(refresh, true);
    return { access_token: access, refresh_token: refresh, expires_in: state.tokenLifetimeSeconds, token_type: 'Bearer', scope: 'payroll.read' };
  };
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const readBody = (req) => new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    state.requests.push(`${req.method} ${url.pathname}`);
    if (req.method === 'GET' && url.pathname === '/oauth/authorize') {
      // The person "signs in and allows access" at once.
      const p = url.searchParams;
      if (p.get('client_id') !== STAND_IN_CLIENT.id || p.get('response_type') !== 'code' || p.get('code_challenge_method') !== 'S256') return json(res, 400, { error: 'invalid_request' });
      const code = token();
      state.codes.set(code, { redirectUri: p.get('redirect_uri'), challenge: p.get('code_challenge') });
      const back = new URL(p.get('redirect_uri'));
      back.searchParams.set('code', code);
      back.searchParams.set('state', p.get('state'));
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      const auth = req.headers.authorization ?? '';
      const [id, secret] = Buffer.from(auth.replace(/^Basic /, ''), 'base64').toString().split(':').map(decodeURIComponent);
      if (id !== STAND_IN_CLIENT.id || secret !== STAND_IN_CLIENT.secret) return json(res, 401, { error: 'invalid_client' });
      const form = new URLSearchParams(await readBody(req));
      state.grants.push(form.get('grant_type'));
      if (form.get('grant_type') === 'authorization_code') {
        const c = state.codes.get(form.get('code'));
        state.codes.delete(form.get('code'));
        const verifierOk = c && createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === c.challenge;
        if (!c || !verifierOk || c.redirectUri !== form.get('redirect_uri')) return json(res, 400, { error: 'invalid_grant' });
        return json(res, 200, issue());
      }
      if (form.get('grant_type') === 'refresh_token') {
        if (!state.refresh.get(form.get('refresh_token'))) return json(res, 400, { error: 'invalid_grant' });
        state.refresh.delete(form.get('refresh_token')); // rotated: each refresh token works once
        return json(res, 200, issue());
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }
    if (url.pathname.startsWith('/api/')) {
      const bearer = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (!state.access.get(bearer)) return json(res, 401, { error: 'invalid_token' });
      if (state.redirectApi) {
        res.writeHead(302, { location: 'http://127.0.0.1:1/elsewhere' });
        return res.end();
      }
      if (state.failApiWith) return json(res, state.failApiWith, { error: 'synthetic failure', secret: 'SYNTHETIC-PROVIDER-ERROR-BODY' });
      if (url.pathname === '/api/organisation') return json(res, 200, state.organisation);
      if (url.pathname === '/api/pay-runs') return json(res, 200, { payRuns: state.payRuns });
      const m = /^\/api\/pay-runs\/([^/]+)$/.exec(url.pathname);
      if (m && state.details.has(decodeURIComponent(m[1]))) return json(res, 200, state.details.get(decodeURIComponent(m[1])));
      return json(res, 404, { error: 'not_found' });
    }
    return json(res, 404, { error: 'not_found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    /** Expire every access token, as if time had passed. */
    expireAccessTokens() {
      state.access.clear();
    },
    async stop() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}
