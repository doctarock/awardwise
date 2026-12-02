/**
 * Request body parsing with a hard size limit and strict content type.
 */
import { PayloadTooLargeError, UnsupportedMediaTypeError, ValidationError } from '../errors.js';

export function isJsonContentType(header) {
  if (!header) return false;
  const type = header.split(';')[0].trim().toLowerCase();
  return type === 'application/json' || /^application\/[a-z0-9.+-]+\+json$/.test(type);
}

/** Read the raw request body as a Buffer, aborting once `limit` bytes are exceeded. */
export function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new PayloadTooLargeError(limit));
      req.resume();
      return;
    }
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        reject(new PayloadTooLargeError(limit));
        req.resume(); // drain the remainder without buffering it
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!done) {
        done = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', (err) => {
      if (!done) {
        done = true;
        reject(err);
      }
    });
  });
}

/** Parse a JSON request body. Empty bodies are rejected. */
export async function readJson(req, limit) {
  if (!isJsonContentType(req.headers['content-type'])) throw new UnsupportedMediaTypeError();
  const raw = await readRawBody(req, limit);
  if (raw.length === 0) throw new ValidationError('The request body must not be empty.');
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new ValidationError('The request body is not valid JSON.');
  }
}
