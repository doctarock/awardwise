/**
 * Cookie parsing and serialisation (RFC 6265 subset).
 */

const NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const VALUE = /^[!#-+\--:<-[\]-~]*$/; // cookie-octet: no space, quote, comma, semicolon or backslash

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    let value = part.slice(idx + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (!NAME.test(name) || Object.hasOwn(out, name)) continue; // first occurrence wins
    out[name] = value;
  }
  return out;
}

/**
 * @param {string} name
 * @param {string} value
 * @param {{ httpOnly?: boolean, secure?: boolean, sameSite?: 'Strict'|'Lax'|'None', path?: string, maxAge?: number }} [opts]
 */
export function serializeCookie(name, value, opts = {}) {
  if (!NAME.test(name)) throw new Error(`Invalid cookie name: ${name}`);
  if (!VALUE.test(value)) throw new Error('Invalid cookie value');
  const parts = [`${name}=${value}`];
  parts.push(`Path=${opts.path ?? '/'}`);
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(opts.maxAge))}`);
  if (opts.httpOnly) parts.push('HttpOnly');
  if (opts.secure) parts.push('Secure');
  if (opts.sameSite) parts.push(`SameSite=${opts.sameSite}`);
  return parts.join('; ');
}
