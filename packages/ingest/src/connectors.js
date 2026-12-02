/**
 * Ingestion connectors: how a feed's target is requested.
 *
 *   fwc_mapd_award One award's six MAPD operations (the award, classifications,
 *                  pay rates, wage allowances, expense allowances, penalties),
 *                  each paged, preserved together as one document
 *                  (`awardwise.mapd-award-bundle/1`). The target is
 *                  {FWC_MAPD_BASE_URL}/api/v1/awards/{code}. Requests are paced by
 *                  MAPD_REQUEST_INTERVAL_MS (ADR-0015).
 *
 *   http_document  A published document (PDF, HTML, Word, …) at a fixed URL.
 *                  No credentials. Host must be in INGEST_ALLOWED_HOSTS.
 *
 *   fwc_mapd       The Fair Work Commission Modern Awards Pay Database API.
 *                  Verified (docs/architecture/external-dependencies.md): the server
 *                  (https://api.fwc.gov.au), the `Ocp-Apim-Subscription-Key` header,
 *                  and, for GET /api/v1/awards (live, 2026-11-25), paging with the
 *                  `page` and `limit` query parameters (limit at most 100) and a
 *                  `_meta` object (current_page, page_count, result_count,
 *                  has_more_results) beside the `results` array.
 *                  Staff configure the request URL per feed. Paging is followed only
 *                  when a response carries that `_meta` object, so endpoints whose
 *                  shape has not been seen are retrieved with one request. A feed URL
 *                  that names a `page` gets exactly that page. The key is read from
 *                  configuration at request time, sent only in a header, never to a
 *                  redirect target, and never stored or logged.
 */
import { PermanentJobError } from '#platform/jobs.js';
import { DOCUMENT_TYPES } from '#knowledgebase/documents.js';
import { checkUrl, normaliseHosts, UrlPolicyError } from './url-policy.js';

/** MAPD paging (verified for GET /api/v1/awards). */
export const MAPD_PAGE_LIMIT = 100;
export const MAPD_MAX_PAGES = 500;
export const PAGED_FORMAT = 'awardwise.paged-api-response/1';

/** Raised when a paged harvest is inconsistent. `retryable`: the data changed while paging. */
export class PagingError extends Error {
  constructor(message, { retryable = false } = {}) {
    super(message);
    this.name = 'PagingError';
    this.retryable = retryable;
  }
}

const isCount = (v) => Number.isInteger(v) && v >= 0;

/**
 * Paging for the MAPD API. Pure functions; the runner does the requests.
 */
export const mapdPager = Object.freeze({
  /** The first request's URL, or null when the feed names its own page (no paging). */
  firstUrl(target) {
    const url = new URL(target);
    if (url.searchParams.has('page')) return null;
    url.searchParams.set('page', '1');
    if (!url.searchParams.has('limit')) url.searchParams.set('limit', String(MAPD_PAGE_LIMIT));
    return url.toString();
  },

  urlForPage(first, page) {
    const url = new URL(first);
    url.searchParams.set('page', String(page));
    return url.toString();
  },

  /**
   * The paging metadata of a response, or null when the response is not a
   * paged result (not JSON, or no `_meta` object with the verified fields).
   */
  readPage(buffer) {
    let doc;
    try {
      doc = JSON.parse(buffer.toString('utf8'));
    } catch {
      return null;
    }
    const meta = doc?._meta;
    if (!meta || typeof meta !== 'object' || !Array.isArray(doc.results)) return null;
    if (!isCount(meta.current_page) || !isCount(meta.page_count) || !isCount(meta.result_count) || typeof meta.has_more_results !== 'boolean') return null;
    return { doc, meta };
  },

  /** Check page `n` (1-based) against the first page. Throws PagingError. */
  checkPage(n, page, first) {
    if (!page) throw new PagingError(`Page ${n} is not a paged JSON response.`);
    const { meta } = page;
    if (meta.current_page !== n) throw new PagingError(`Page ${n} reported itself as page ${meta.current_page}.`);
    if (first && (meta.page_count !== first.meta.page_count || meta.result_count !== first.meta.result_count)) {
      throw new PagingError('The result set changed while it was being retrieved.', { retryable: true });
    }
    if (meta.has_more_results && n >= meta.page_count) throw new PagingError(`Page ${n} of ${meta.page_count} claims more results.`);
  },

  /**
   * Combine checked pages into the document that is preserved. Each page's
   * body is embedded as the exact text the API sent (it is already valid
   * JSON), so numbers such as rates are never re-serialised and each
   * embedded body still hashes to its recorded sha256.
   */
  combine(pages) {
    const expected = pages[0].page.meta.result_count;
    const got = pages.reduce((n, p) => n + p.page.doc.results.length, 0);
    if (got !== expected) {
      throw new PagingError(`Retrieved ${got} results but the API reported ${expected}.`, { retryable: true });
    }
    const parts = pages.map((p) => `{"url":${JSON.stringify(p.url)},"sha256":${JSON.stringify(p.sha256)},"body":\n${p.raw.toString('utf8')}\n}`);
    return Buffer.from(`{"format":${JSON.stringify(PAGED_FORMAT)},"pages":[\n${parts.join(',\n')}\n]}\n`, 'utf8');
  },
});

export const BUNDLE_FORMAT = 'awardwise.mapd-award-bundle/1';

/** The six per-award operations, in the order they are retrieved and preserved. */
export const MAPD_AWARD_PARTS = Object.freeze(['award', 'classifications', 'pay-rates', 'wage-allowances', 'expense-allowances', 'penalties']);

const MAPD_AWARD_CODE = /^[A-Za-z0-9]{1,20}$/;

/** Shared by both MAPD connectors. */
const mapdBase = {
  retrievalMethod: 'api',
  defaultMediaTypes: ['application/json'],
  needsKey: (config) => !config.FWC_MAPD_SUBSCRIPTION_KEY,
  policy: (config) => ({ allowedHosts: [new URL(config.FWC_MAPD_BASE_URL).host.toLowerCase()], allowInsecureHttp: config.INGEST_ALLOW_INSECURE_HTTP }),
  // The subscription key must never be sent anywhere but the API itself.
  maxRedirects: () => 0,
  pager: mapdPager,
  maxPages: MAPD_MAX_PAGES,
  requestIntervalMs: (config) => config.MAPD_REQUEST_INTERVAL_MS,
  maxRequests: (config) => config.MAPD_MAX_REQUESTS_PER_CHECK,
  secretHeaders(config) {
    if (!config.FWC_MAPD_SUBSCRIPTION_KEY) {
      throw new PermanentJobError('FWC_MAPD_SUBSCRIPTION_KEY is not configured; the MAPD connector cannot run.');
    }
    return { 'ocp-apim-subscription-key': config.FWC_MAPD_SUBSCRIPTION_KEY };
  },
};

function mapdBasePath(config) {
  const base = new URL(config.FWC_MAPD_BASE_URL);
  return { base, basePath: base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/` };
}

function parseTarget(url) {
  try {
    return new URL(url);
  } catch {
    throw new UrlPolicyError('The URL is not valid.');
  }
}

export const CONNECTORS = Object.freeze({
  http_document: {
    label: 'Document at a URL',
    retrievalMethod: 'http',
    defaultMediaTypes: Object.keys(DOCUMENT_TYPES),
    needsKey: () => false,
    policy: (config) => ({ allowedHosts: normaliseHosts(config.INGEST_ALLOWED_HOSTS), allowInsecureHttp: config.INGEST_ALLOW_INSECURE_HTTP }),
    maxRedirects: (config) => config.INGEST_MAX_REDIRECTS,
    secretHeaders: () => ({}),
    checkTarget(url, config) {
      checkUrl(url, this.policy(config));
    },
  },
  fwc_mapd: {
    ...mapdBase,
    label: 'FWC MAPD API (one request URL)',
    checkTarget(url, config) {
      const { base, basePath } = mapdBasePath(config);
      const parsed = parseTarget(url);
      if (parsed.origin !== base.origin || !(parsed.pathname + '/').startsWith(basePath)) {
        throw new UrlPolicyError(`MAPD feeds must target ${base.origin}${base.pathname === '/' ? '' : base.pathname}.`);
      }
      checkUrl(url, this.policy(config));
    },
  },
  fwc_mapd_award: {
    ...mapdBase,
    label: 'FWC MAPD API (one award, all six operations)',
    checkTarget(url, config) {
      const { base, basePath } = mapdBasePath(config);
      const parsed = parseTarget(url);
      const prefix = `${basePath}api/v1/awards/`;
      const code = parsed.pathname.startsWith(prefix) ? parsed.pathname.slice(prefix.length) : '';
      if (parsed.origin !== base.origin || !MAPD_AWARD_CODE.test(code) || parsed.search || parsed.hash) {
        throw new UrlPolicyError(`MAPD award feeds must target ${base.origin}${prefix}{award code}, with no query.`);
      }
      checkUrl(url, this.policy(config));
    },
    /** The six request URLs (before paging) for an award target. */
    parts(target) {
      return MAPD_AWARD_PARTS.map((name) => ({ name, url: name === 'award' ? target : `${target}/${name}` }));
    },
    /** Every part must be a paged result. */
    requirePaged: true,
    combineParts(parts) {
      const body = parts.map((p) => `{"name":${JSON.stringify(p.name)},"document":\n${p.body.toString('utf8')}}`);
      return Buffer.from(`{"format":${JSON.stringify(BUNDLE_FORMAT)},"parts":[\n${body.join(',\n')}\n]}\n`, 'utf8');
    },
  },
});

export function getConnector(name) {
  const c = CONNECTORS[name];
  if (!c) throw new PermanentJobError(`Unknown connector: ${name}`);
  return c;
}

/** Media types a feed accepts: its own list, or the connector default. */
export function acceptedMediaTypes(feed) {
  const own = feed.accept_media_types ?? feed.acceptMediaTypes ?? [];
  return own.length ? own : getConnector(feed.connector).defaultMediaTypes;
}
