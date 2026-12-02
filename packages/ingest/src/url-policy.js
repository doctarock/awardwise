/**
 * Which URLs ingestion may request.
 *
 * Feeds are configured by staff, but the worker must still not become a
 * general-purpose fetcher (SSRF). A URL is allowed only if:
 *   - its scheme is https (http only when INGEST_ALLOW_INSECURE_HTTP, never in production);
 *   - its host is exactly one of the allowed hosts (no wildcard or suffix matching);
 *   - it carries no embedded credentials;
 *   - it carries no secret-looking query parameters (credentials go in headers, and
 *     requested URLs are stored in the retrieval log).
 * The same check is applied to every redirect target.
 */

const SECRET_PARAM = /^(subscription[-_]?key|api[-_]?key|key|token|access[-_]?token|secret|password|sig|signature)$/i;

export class UrlPolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UrlPolicyError';
  }
}

export function normaliseHosts(hosts) {
  return [...new Set((hosts ?? []).map((h) => String(h).trim().toLowerCase()).filter(Boolean))];
}

/**
 * @param {string} raw
 * @param {{ allowedHosts: string[], allowInsecureHttp: boolean }} policy
 * @returns {URL}
 */
export function checkUrl(raw, { allowedHosts, allowInsecureHttp }) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new UrlPolicyError('The URL is not valid.');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowInsecureHttp)) {
    throw new UrlPolicyError(allowInsecureHttp ? 'The URL must use http or https.' : 'The URL must use https.');
  }
  if (url.username || url.password) throw new UrlPolicyError('The URL must not contain credentials.');
  const hosts = normaliseHosts(allowedHosts);
  // url.host includes a non-default port; both host and hostname forms may be listed.
  if (!hosts.includes(url.host.toLowerCase()) && !hosts.includes(url.hostname.toLowerCase())) {
    throw new UrlPolicyError(`The host ${url.hostname} is not in the allowed list (INGEST_ALLOWED_HOSTS).`);
  }
  for (const name of url.searchParams.keys()) {
    if (SECRET_PARAM.test(name)) throw new UrlPolicyError(`The URL must not carry credentials in the query string (${name}).`);
  }
  url.hash = '';
  return url;
}
