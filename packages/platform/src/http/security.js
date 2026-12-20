/**
 * Security headers and request-identifier handling.
 *
 * CSP is strict: same-origin scripts/styles only, no inline script, no
 * framing. Frontend code must therefore live in static .js/.css files.
 */
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';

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

/**
 * Client IP. X-Forwarded-For is honoured only when configured to trust a
 * proxy, and then only the part the trusted proxies wrote: each proxy
 * appends the address it received the request from, so with `hops` proxies
 * in front the client is the hops-th entry from the right. Entries to its
 * left were sent by the client and can say anything, so they are never used.
 * A missing or malformed entry falls back to the connection's address.
 */
export function clientIp(req, trustProxy, hops = 1) {
  const socketIp = req.socket?.remoteAddress ?? 'unknown';
  if (!trustProxy) return socketIp;
  const xff = req.headers['x-forwarded-for'];
  const entries = (Array.isArray(xff) ? xff.join(',') : xff ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const candidate = entries.length >= hops ? entries[entries.length - hops] : null;
  return candidate && isIP(candidate) ? candidate : socketIp;
}
