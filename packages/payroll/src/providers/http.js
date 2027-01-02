/**
 * Outbound requests to a payroll provider (ADR-0037).
 *
 * * Only to the provider's own origins, fixed by its adapter and settings; a
 *   path can never point elsewhere.
 * * HTTPS only. Plain HTTP only to a loopback stand-in outside production.
 * * No redirects are followed, responses are capped in size, and every request
 *   has a time limit.
 * * Read-only: GET for data. The only POST is to the token endpoint.
 * * The access token is sent only as a bearer header and never logged or
 *   stored in an error. Error messages keep the status and a short reason,
 *   never the response body.
 * * Every data response is kept exactly as received (`received`), to be stored
 *   with the sync run as its raw payloads.
 */

export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export class ProviderRequestError extends Error {
  constructor(message, { status = null, permanent = false } = {}) {
    super(message);
    this.name = 'ProviderRequestError';
    this.status = status;
    this.permanent = permanent;
  }
}

/** Is this an origin requests may go to? */
export function assertAllowedOrigin(url, { allowLoopbackHttp = false } = {}) {
  const u = new URL(url);
  if (u.username || u.password) throw new ProviderRequestError('A provider address must not contain credentials.', { permanent: true });
  if (u.protocol === 'https:') return u;
  if (u.protocol === 'http:' && allowLoopbackHttp && LOOPBACK.has(u.hostname)) return u;
  throw new ProviderRequestError(`Requests to a payroll provider use https (got ${u.protocol}//${u.host}).`, { permanent: true });
}

async function readCapped(res) {
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new ProviderRequestError(`The provider's response is larger than ${MAX_RESPONSE_BYTES / 1024 / 1024} MB.`, { permanent: true });
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/**
 * One request. `url` must start with one of `origins`.
 * @returns {Promise<{ status: number, mediaType: string, body: Buffer }>}
 */
export async function providerRequest(url, { method = 'GET', headers = {}, body, origins, timeoutMs, fetchImpl = fetch, allowLoopbackHttp = false }) {
  const target = assertAllowedOrigin(url, { allowLoopbackHttp });
  if (!origins.includes(target.origin)) throw new ProviderRequestError(`${target.origin} is not an address of this provider.`, { permanent: true });
  let res;
  try {
    res = await fetchImpl(target.href, { method, headers: { accept: 'application/json', ...headers }, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    throw new ProviderRequestError(timedOut ? `The provider did not answer within ${Math.round(timeoutMs / 1000)} seconds.` : 'The provider could not be reached.');
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    throw new ProviderRequestError(`The provider answered with a redirect (${res.status}), which is not followed.`, { status: res.status, permanent: true });
  }
  const bytes = await readCapped(res);
  return { status: res.status, mediaType: (res.headers.get('content-type') ?? 'application/octet-stream').slice(0, 200), body: bytes };
}

const reasonFor = (status) => (status === 401 ? 'the provider no longer accepts this connection\'s sign-in; sign in to the provider again'
  : status === 403 ? 'the provider refused access to this data'
    : status === 404 ? 'the provider has no such record'
      : status === 429 ? 'the provider asked AwardWise to slow down; try again later'
        : status >= 500 ? 'the provider had a problem; try again later' : 'the provider refused the request');

/**
 * A read-only client for one sync: GET only, bearer token, and every response
 * kept. `getJson(path)` returns the parsed body and the ordinal of the kept payload.
 */
export function createProviderApi({ apiBase, accessToken, extraHeaders = {}, timeoutMs, fetchImpl, allowLoopbackHttp = false, maxRequests = 500 }) {
  const base = assertAllowedOrigin(apiBase, { allowLoopbackHttp });
  const received = [];
  let requests = 0;
  return {
    received,
    async getJson(path) {
      if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) throw new ProviderRequestError('A provider path starts with a single /.', { permanent: true });
      requests += 1;
      if (requests > maxRequests) throw new ProviderRequestError(`A sync makes at most ${maxRequests} requests.`, { permanent: true });
      const url = new URL(base.href.replace(/\/$/, '') + path);
      const r = await providerRequest(url.href, {
        headers: { authorization: `Bearer ${accessToken}`, ...extraHeaders }, origins: [base.origin], timeoutMs, fetchImpl, allowLoopbackHttp,
      });
      if (r.status !== 200) throw new ProviderRequestError(`GET ${url.pathname} answered ${r.status}: ${reasonFor(r.status)}.`, { status: r.status, permanent: r.status === 401 || r.status === 403 });
      let json;
      try {
        json = JSON.parse(r.body.toString('utf8'));
      } catch {
        throw new ProviderRequestError(`GET ${url.pathname} did not answer with JSON.`, { permanent: true });
      }
      received.push({ source: `GET ${url.pathname}${url.search}`.slice(0, 500), mediaType: r.mediaType, body: r.body });
      return { json, ordinal: received.length - 1 };
    },
  };
}
