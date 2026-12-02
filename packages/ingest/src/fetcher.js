/**
 * Bounded HTTP retrieval for ingestion.
 *
 * - Conditional requests (If-None-Match / If-Modified-Since) from the feed's last response.
 * - Redirects are followed manually, at most `maxRedirects`, and every target
 *   is re-checked against the URL policy. Secret headers are never sent to a
 *   redirect target (connectors that use them set maxRedirects to 0).
 * - The body is streamed and abandoned as soon as it exceeds `maxBytes`.
 * - Timeouts and the worker's shutdown signal abort the request.
 *
 * Returns a plain description of what happened. Classification into
 * retryable and permanent failures is done by the caller.
 */
import { checkUrl } from './url-policy.js';

export class FetchFailure extends Error {
  /** @param {'network_error'|'rejected'} kind */
  constructor(kind, message, details = {}) {
    super(message);
    this.name = 'FetchFailure';
    this.kind = kind;
    Object.assign(this, details);
  }
}

/** Response headers worth keeping in the retrieval log (never cookies or auth). */
const KEPT_RESPONSE_HEADERS = ['content-type', 'content-length', 'etag', 'last-modified', 'date', 'cache-control', 'retry-after', 'location', 'content-disposition'];

function keptHeaders(headers) {
  const out = {};
  for (const name of KEPT_RESPONSE_HEADERS) {
    const v = headers.get(name);
    if (v !== null) out[name] = v.slice(0, 500);
  }
  return out;
}

async function readBounded(response, maxBytes) {
  if (!response.body) return Buffer.alloc(0);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body.cancel().catch(() => {});
    throw new FetchFailure('rejected', `The response is larger than the limit of ${maxBytes} bytes.`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new FetchFailure('rejected', `The response is larger than the limit of ${maxBytes} bytes.`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

/**
 * @param {{
 *   url: string,
 *   headers?: Record<string,string>,          sent only to the original URL
 *   conditional?: { etag?: string|null, lastModified?: string|null },
 *   policy: { allowedHosts: string[], allowInsecureHttp: boolean },
 *   maxRedirects: number,
 *   maxBytes: number,
 *   timeoutMs: number,
 *   userAgent: string,
 *   accept?: string,
 *   signal?: AbortSignal,
 *   fetchImpl?: typeof fetch,
 * }} req
 */
export async function fetchDocument(req) {
  const fetchImpl = req.fetchImpl ?? fetch;
  const requestHeaders = {};
  if (req.conditional?.etag) requestHeaders['if-none-match'] = req.conditional.etag;
  if (req.conditional?.lastModified) requestHeaders['if-modified-since'] = req.conditional.lastModified;

  const signals = [AbortSignal.timeout(req.timeoutMs)];
  if (req.signal) signals.push(req.signal);
  const signal = AbortSignal.any(signals);

  let url = checkUrl(req.url, req.policy);
  const started = Date.now();
  const base = { requestedUrl: url.toString(), requestHeaders };
  let redirects = 0;

  for (;;) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: {
          'user-agent': req.userAgent,
          accept: req.accept ?? '*/*',
          ...requestHeaders,
          ...(redirects === 0 ? req.headers ?? {} : {}),
        },
      });
    } catch (err) {
      const reason = signal.aborted ? (req.signal?.aborted ? 'The worker is shutting down.' : `No response within ${req.timeoutMs} ms.`) : `Network error: ${err?.cause?.code ?? err?.message ?? 'unknown'}`;
      throw new FetchFailure('network_error', reason, { ...base, finalUrl: url.toString(), durationMs: Date.now() - started });
    }

    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get('location');
      if (!location) {
        return { ...base, finalUrl: url.toString(), status: response.status, headers: keptHeaders(response.headers), body: null, durationMs: Date.now() - started };
      }
      if (redirects >= req.maxRedirects) {
        throw new FetchFailure('rejected', `Too many redirects (limit ${req.maxRedirects}).`, { ...base, finalUrl: url.toString(), status: response.status, durationMs: Date.now() - started });
      }
      try {
        url = checkUrl(new URL(location, url).toString(), req.policy);
      } catch (err) {
        throw new FetchFailure('rejected', `Redirect refused: ${err.message}`, { ...base, finalUrl: url.toString(), status: response.status, durationMs: Date.now() - started });
      }
      redirects += 1;
      continue;
    }

    const result = { ...base, finalUrl: url.toString(), status: response.status, headers: keptHeaders(response.headers) };
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      return { ...result, body: null, durationMs: Date.now() - started };
    }
    try {
      const body = await readBounded(response, req.maxBytes);
      return { ...result, body, durationMs: Date.now() - started };
    } catch (err) {
      if (err instanceof FetchFailure) Object.assign(err, result, { durationMs: Date.now() - started });
      else throw new FetchFailure('network_error', `The response was interrupted: ${err?.message}`, { ...result, durationMs: Date.now() - started });
      throw err;
    }
  }
}
