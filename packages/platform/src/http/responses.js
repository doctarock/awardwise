/**
 * Consistent API response envelope.
 *
 *   Success:  { "data": <payload>, "meta"?: { ... } }
 *   Error:    { "error": { "code", "message", "details"?, "requestId" } }
 *
 * Handlers return an HttpResponse (via the helpers below) or a plain value,
 * which is treated as `ok(value)`.
 */

export class HttpResponse {
  constructor(status, body, headers = {}) {
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

export const ok = (data, meta, headers) => new HttpResponse(200, meta ? { data, meta } : { data }, headers);
export const created = (data, location) =>
  new HttpResponse(201, { data }, location ? { location } : {});
export const accepted = (data) => new HttpResponse(202, { data });
export const noContent = () => new HttpResponse(204, null);

/** A non-JSON body (e.g. a CSV report), sent after the transaction commits like any other response. */
export class RawResponse extends HttpResponse {
  constructor(body, contentType, headers = {}) {
    super(200, null, { 'content-type': contentType, ...headers });
    this.raw = body;
  }
}
export const attachment = (body, contentType, filename) => new RawResponse(body, contentType, {
  'content-disposition': `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
});

export function errorBody(err, requestId) {
  const body = { error: { code: err.code, message: err.message, requestId } };
  if (err.details !== undefined) body.error.details = err.details;
  return body;
}

export function sendJson(res, status, body, headers = {}) {
  const payload = body === null ? '' : JSON.stringify(body);
  res.statusCode = status;
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  if (payload) {
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('content-length', Buffer.byteLength(payload));
  }
  res.end(res.req?.method === 'HEAD' ? undefined : payload);
}
