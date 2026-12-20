/**
 * Request pipeline for node:http.
 *
 * Order: request id → security headers → rate limit → route match (API) →
 * static files → 404. Every response carries x-request-id. Errors are mapped
 * to the standard error envelope; unexpected errors are logged with a stack
 * trace and reported to the client generically.
 *
 * Access logs record method, path (never the query string, which could carry
 * tokens), status and duration — never bodies or auth headers.
 */
import { AppError, MethodNotAllowedError, NotFoundError, RateLimitedError } from '../errors.js';
import { readJson, readRawBody } from './body.js';
import { HttpResponse, RawResponse, errorBody, ok, sendJson } from './responses.js';
import { applySecurityHeaders, clientIp, resolveRequestId, securityHeaders } from './security.js';
import { serveStatic } from './static.js';

/**
 * @param {{
 *   router: ReturnType<import('./router.js').createRouter>,
 *   logger: ReturnType<import('../logger.js').createLogger>,
 *   config: { NODE_ENV: string, TRUST_PROXY: boolean, TRUST_PROXY_HOPS?: number, HTTP_BODY_LIMIT_BYTES: number },
 *   rateLimiter?: ReturnType<import('./rate-limit.js').createRateLimiter>,
 *   staticRoots?: { prefix: string, dir: string }[],
 *   services?: object,
 *   errorReporter?: ReturnType<import('../monitoring.js').createErrorReporter> | null,
 * }} deps
 */
export function createHttpHandler({ router, logger, config, rateLimiter, staticRoots = [], services = {}, errorReporter = null }) {
  const headers = securityHeaders({ production: config.NODE_ENV === 'production' });

  function sendError(res, err, requestId, log, location) {
    let appErr = err;
    if (!(err instanceof AppError) || err.status >= 500) {
      errorReporter?.report({ kind: 'request', location, err, requestId });
    }
    if (!(err instanceof AppError)) {
      log.error('unhandled error', { err });
      appErr = new AppError('internal_error', 'An unexpected error occurred.', { status: 500, expose: false });
    } else if (appErr.status >= 500) {
      log.error('request failed', { err });
    }
    const exposed = appErr.expose
      ? appErr
      : { code: 'internal_error', message: 'An unexpected error occurred.' };
    const extra = {};
    if (appErr instanceof MethodNotAllowedError) extra.allow = appErr.allowed.join(', ');
    if (appErr instanceof RateLimitedError) extra['retry-after'] = String(appErr.retryAfterSeconds);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    sendJson(res, appErr.status, errorBody(exposed, requestId), { 'cache-control': 'no-store', ...extra });
  }

  return async function handle(req, res) {
    const started = process.hrtime.bigint();
    const requestId = resolveRequestId(req.headers['x-request-id']);
    const log = logger.child({ requestId });
    const ip = clientIp(req, config.TRUST_PROXY, config.TRUST_PROXY_HOPS ?? 1);
    res.setHeader('x-request-id', requestId);
    applySecurityHeaders(res, headers);

    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      url = new URL('http://localhost/');
    }

    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      const fields = { method: req.method, path: url.pathname, status: res.statusCode, durationMs: Math.round(durationMs * 10) / 10 };
      if (url.pathname.startsWith('/health/')) log.debug('request', fields);
      else log.info('request', fields);
    });

    // The route pattern, never the path, which can hold identifiers.
    let location = `${req.method} (no route)`;
    try {
      if (rateLimiter && !url.pathname.startsWith('/health/')) {
        const r = rateLimiter.hit(ip);
        res.setHeader('ratelimit-limit', String(r.limit));
        res.setHeader('ratelimit-remaining', String(r.remaining));
        if (!r.allowed) throw new RateLimitedError(r.retryAfterSeconds);
      }

      const match = router.match(req.method ?? 'GET', url.pathname);
      if (match && 'route' in match) {
        location = `${req.method} ${match.route.pattern}`;
        const ctx = {
          req,
          res,
          url,
          params: match.params,
          query: url.searchParams,
          requestId,
          ip,
          log,
          config,
          services,
          body: () => readJson(req, config.HTTP_BODY_LIMIT_BYTES),
          rawBody: (limit) => readRawBody(req, limit),
        };
        let result = await match.route.handler(ctx);
        if (res.writableEnded) return; // handler streamed its own response
        if (!(result instanceof HttpResponse)) result = ok(result ?? null);
        if (result instanceof RawResponse) {
          res.statusCode = result.status;
          for (const [k, v] of Object.entries({ 'cache-control': 'no-store', ...result.headers })) res.setHeader(k, v);
          res.setHeader('content-length', Buffer.byteLength(result.raw));
          res.end(req.method === 'HEAD' ? undefined : result.raw);
          return;
        }
        sendJson(res, result.status, result.body, { 'cache-control': 'no-store', ...result.headers });
        return;
      }
      if (match && 'allowed' in match) throw new MethodNotAllowedError(match.allowed);

      if (!url.pathname.startsWith('/api/')) {
        for (const { prefix, dir } of staticRoots) {
          if (url.pathname === prefix.replace(/\/$/, '') || url.pathname.startsWith(prefix)) {
            const rel = url.pathname.slice(prefix.replace(/\/$/, '').length) || '/';
            if (await serveStatic(req, res, dir, rel)) return;
          }
        }
      }
      throw new NotFoundError();
    } catch (err) {
      sendError(res, err, requestId, log, location);
    }
  };
}
