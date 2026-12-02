/**
 * Keyset (cursor) pagination helpers.
 *
 * Cursors are opaque base64url-encoded JSON. They are a navigation aid, not a
 * security boundary: every query using a decoded cursor must still apply the
 * caller's authorisation and tenant scope.
 */
import { ValidationError } from '../errors.js';

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

export function encodeCursor(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export function decodeCursor(cursor) {
  if (typeof cursor !== 'string' || cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new ValidationError('Invalid pagination cursor.', { field: 'cursor' });
  }
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (value === null || typeof value !== 'object') throw new Error('not an object');
    return value;
  } catch {
    throw new ValidationError('Invalid pagination cursor.', { field: 'cursor' });
  }
}

/** @param {URLSearchParams} searchParams */
export function parsePagination(searchParams) {
  const rawLimit = searchParams.get('limit');
  let limit = DEFAULT_LIMIT;
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > MAX_LIMIT) {
      throw new ValidationError(`limit must be an integer between 1 and ${MAX_LIMIT}.`, { field: 'limit' });
    }
    limit = Number(rawLimit);
  }
  const rawCursor = searchParams.get('cursor');
  return { limit, cursor: rawCursor ? decodeCursor(rawCursor) : null };
}

/**
 * Build the `meta.page` block. Pass `limit + 1` rows from the query; the extra
 * row (if present) indicates there is a next page.
 */
export function pageResult(rows, limit, cursorFor) {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  return {
    items,
    meta: { page: { limit, nextCursor: hasMore ? encodeCursor(cursorFor(items.at(-1))) : null } },
  };
}
