/**
 * Security headers and request-identifier handling.
 *
 * CSP is strict: same-origin scripts/styles only, no inline script, no
 * framing. Frontend code must therefore live in static .js/.css files.
 */
import { randomUUID } from 'node:crypto';

const BASE_HEADERS = {
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'x-dns-prefetch-control': 'off',
};

export function securityHeaders({ production }) {
  const headers = { ...BASE_HEADERS };
  if (production) headers['strict-transport-security'] = 'max-age=31536000; includeSubDomains';
  return headers;
}

export function applySecurityHeaders(res, headers) {
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.removeHeader('x-powered-by');
}

const REQUEST_ID = /^[A-Za-z0-9._-]{8,128}$/;

/** Accept a well-formed inbound x-request-id (e.g. from a load balancer), otherwise generate one. */
export function resolveRequestId(header) {
  const value = Array.isArray(header) ? header[0] : header;
  return value && REQUEST_ID.test(value) ? value : randomUUID();
}

/** Client IP; only honours X-Forwarded-For when explicitly configured to trust a proxy. */
export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket?.remoteAddress ?? 'unknown';
}
