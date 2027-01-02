/**
 * Signing in to a payroll provider: OAuth 2.0 authorisation code with PKCE
 * (RFC 6749, RFC 7636), and refreshing tokens (ADR-0037).
 *
 * The state sent to the provider is `<organisation id>.<32 random bytes>`: the
 * page the provider sends the person back to needs the organisation, and only
 * the SHA-256 of the whole state is stored. The PKCE verifier is stored
 * encrypted until the code is exchanged.
 */
import { createHash, randomBytes } from 'node:crypto';
import { providerRequest, ProviderRequestError } from './http.js';

const b64url = (buf) => buf.toString('base64url');
export const sha256 = (s) => createHash('sha256').update(s).digest();

/** A new state for an organisation, and its hash. */
export function newState(organisationId) {
  const state = `${organisationId}.${b64url(randomBytes(32))}`;
  return { state, stateHash: sha256(state) };
}

/** The organisation a state names, or null if it is not one of ours. */
export function organisationOfState(state) {
  const m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.[A-Za-z0-9_-]{43}$/.exec(String(state ?? ''));
  return m ? m[1] : null;
}

export function newPkce() {
  const verifier = b64url(randomBytes(48));
  return { verifier, challenge: b64url(sha256(verifier)) };
}

/** Where to send the person to sign in to the provider. */
export function authoriseUrl(endpoints, { redirectUri, state, challenge }) {
  const u = new URL(endpoints.authorizeUrl);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', endpoints.clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  if (endpoints.scopes?.length) u.searchParams.set('scope', endpoints.scopes.join(' '));
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return u.href;
}

/** The redirect URI registered with every provider: the employer portal. */
export const redirectUriFor = (config) => `${new URL(config.PUBLIC_BASE_URL).origin}/portal/`;

/**
 * POST to the token endpoint. The client authenticates with HTTP Basic, as
 * RFC 6749 recommends; nothing of the answer is logged.
 * @returns {Promise<{ accessToken: string, refreshToken: string|null, expiresAt: Date|null, scope: string|null }>}
 */
async function tokenRequest(endpoints, form, { timeoutMs, fetchImpl }) {
  const basic = Buffer.from(`${encodeURIComponent(endpoints.clientId)}:${encodeURIComponent(endpoints.clientSecret)}`).toString('base64');
  const tokenUrl = new URL(endpoints.tokenUrl);
  const r = await providerRequest(tokenUrl.href, {
    method: 'POST',
    headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
    origins: [tokenUrl.origin], timeoutMs, fetchImpl, allowLoopbackHttp: endpoints.allowLoopbackHttp,
  });
  let json = null;
  try {
    json = JSON.parse(r.body.toString('utf8'));
  } catch { /* reported below */ }
  if (r.status !== 200 || !json || typeof json.access_token !== 'string' || !json.access_token) {
    const code = typeof json?.error === 'string' && /^[a-z_]{1,40}$/.test(json.error) ? ` (${json.error})` : '';
    throw new ProviderRequestError(`The provider did not issue tokens: it answered ${r.status}${code}.`, { status: r.status, permanent: r.status === 400 || r.status === 401 });
  }
  if (json.access_token.length > 8000 || (json.refresh_token !== undefined && (typeof json.refresh_token !== 'string' || json.refresh_token.length > 8000))) {
    throw new ProviderRequestError('The provider issued tokens AwardWise cannot store.', { permanent: true });
  }
  const seconds = Number(json.expires_in);
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token ?? null,
    expiresAt: Number.isFinite(seconds) && seconds > 0 ? new Date(Date.now() + seconds * 1000) : null,
    scope: typeof json.scope === 'string' ? json.scope.slice(0, 2000) : null,
  };
}

export function exchangeCode(endpoints, { code, redirectUri, verifier }, opts) {
  return tokenRequest(endpoints, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier }, opts);
}

export function refreshTokens(endpoints, { refreshToken }, opts) {
  return tokenRequest(endpoints, { grant_type: 'refresh_token', refresh_token: refreshToken }, opts);
}
