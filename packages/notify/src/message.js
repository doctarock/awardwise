/**
 * Plain-text email messages (RFC 5322 / MIME), built without dependencies.
 *
 * Header values are single-line by construction: CR and LF are replaced, so
 * no caller can inject headers. Non-ASCII header text is RFC 2047 encoded.
 * Bodies are UTF-8, base64-encoded, so no body line can start with "." or
 * exceed the SMTP line limit.
 */
import { randomUUID } from 'node:crypto';

// Deliberately conservative: no quoted local parts, comments or IP literals.
const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function isEmailAddress(value) {
  return typeof value === 'string' && value.length <= 254 && ADDRESS.test(value);
}

/**
 * Parse "Display Name <user@example.com>" or "user@example.com".
 * @returns {{ name: string|null, address: string }}
 */
export function parseMailbox(value) {
  if (typeof value !== 'string') throw new Error('A mailbox must be a string.');
  const text = value.trim();
  const m = /^(.*?)\s*<([^<>]+)>$/.exec(text);
  const name = m ? m[1].replace(/^"(.*)"$/, '$1').trim() || null : null;
  const address = (m ? m[2] : text).trim();
  if (!isEmailAddress(address)) throw new Error('The mailbox does not contain a valid email address.');
  if (name && /[\r\n<>"]/.test(name)) throw new Error('The mailbox display name contains characters that are not allowed.');
  return { name, address };
}

/** Collapse anything that could break out of a header line. */
function singleLine(text) {
  return String(text).replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

/** RFC 2047 encoded-words (base64), split on character boundaries, each at most 75 characters. */
export function encodeHeaderText(text) {
  const value = singleLine(text);
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  const words = [];
  let chunk = [];
  let size = 0;
  for (const ch of value) {
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (size + bytes > 45) {
      words.push(chunk.join(''));
      chunk = [];
      size = 0;
    }
    chunk.push(ch);
    size += bytes;
  }
  if (chunk.length) words.push(chunk.join(''));
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

export function formatMailbox({ name, address }) {
  if (!name) return address;
  const clean = singleLine(name);
  const display = /^[\x20-\x7e]*$/.test(clean) ? `"${clean.replace(/["\\]/g, '\\$&')}"` : encodeHeaderText(clean);
  return `${display} <${address}>`;
}

function base64Lines(text) {
  const encoded = Buffer.from(text, 'utf8').toString('base64');
  return encoded.match(/.{1,76}/g)?.join('\r\n') ?? '';
}

/**
 * @param {{ from: { name: string|null, address: string }, to: string, subject: string, text: string,
 *           date?: Date, messageId?: string }} m
 * @returns {{ messageId: string, data: string }} data uses CRLF line endings and ends with CRLF
 */
export function buildMessage({ from, to, subject, text, date = new Date(), messageId }) {
  if (!isEmailAddress(to)) throw new Error('The recipient address is not valid.');
  const domain = from.address.split('@')[1];
  const id = messageId ?? `<${randomUUID()}@${domain}>`;
  const body = String(text).replace(/\r\n?/g, '\n').replace(/\n/g, '\r\n');
  const headers = [
    `From: ${formatMailbox(from)}`,
    `To: ${to}`,
    `Subject: ${encodeHeaderText(subject)}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: ${id}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    // RFC 3834: suppress vacation and other automatic replies.
    'Auto-Submitted: auto-generated',
  ];
  return { messageId: id, data: `${headers.join('\r\n')}\r\n\r\n${base64Lines(body)}\r\n` };
}

/** SMTP transparency (RFC 5321 §4.5.2): double a leading "." on every line. */
export function dotStuff(data) {
  return data.replace(/(^|\r\n)\./g, '$1..');
}
