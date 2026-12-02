/**
 * Small declarative input validator.
 *
 * A shape maps field names to specs:
 *   { type: 'string'|'email'|'enum'|'date'|'uuid'|'boolean'|'integer',
 *     required?, nullable?, min?, max?, pattern?, values?, lowercase?, trim? (default true) }
 *
 * - Unknown fields are rejected (no mass assignment).
 * - `partial: true` (for PATCH) makes every field optional but requires at least one.
 * - All problems are reported together as ValidationError details:
 *   [{ field, message }].
 * - Returns a new object containing only recognised, normalised fields.
 */
import { ValidationError } from './errors.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isUuid(value) {
  return typeof value === 'string' && UUID.test(value);
}

export function isValidDate(value) {
  const m = typeof value === 'string' && DATE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function normaliseEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : value;
}

function checkField(name, spec, raw, problems) {
  const fail = (message) => problems.push({ field: name, message });
  if (raw === null) {
    if (spec.nullable) return null;
    fail('must not be null');
    return undefined;
  }
  switch (spec.type) {
    case 'string':
    case 'email': {
      if (typeof raw !== 'string') return fail('must be a string');
      let s = spec.trim === false ? raw : raw.trim();
      if (spec.type === 'email' || spec.lowercase) s = s.toLowerCase();
      if (s.length === 0 && spec.nullable) return null;
      const min = spec.min ?? 1;
      const max = spec.max ?? (spec.type === 'email' ? 254 : 1000);
      if (s.length < min) return fail(min === 1 ? 'must not be empty' : `must be at least ${min} characters`);
      if (s.length > max) return fail(`must be at most ${max} characters`);
      if (spec.type === 'email' && !EMAIL.test(s)) return fail('must be a valid email address');
      if (spec.pattern && !spec.pattern.test(s)) return fail(spec.patternMessage ?? 'has an invalid format');
      return s;
    }
    case 'enum':
      if (!spec.values.includes(raw)) return fail(`must be one of: ${spec.values.join(', ')}`);
      return raw;
    case 'date':
      if (!isValidDate(raw)) return fail('must be a valid date (YYYY-MM-DD)');
      return raw;
    case 'uuid':
      if (!isUuid(raw)) return fail('must be a valid identifier');
      return raw.toLowerCase();
    case 'boolean':
      if (typeof raw !== 'boolean') return fail('must be true or false');
      return raw;
    case 'integer':
      if (!Number.isInteger(raw)) return fail('must be an integer');
      if (spec.min !== undefined && raw < spec.min) return fail(`must be >= ${spec.min}`);
      if (spec.max !== undefined && raw > spec.max) return fail(`must be <= ${spec.max}`);
      return raw;
    default:
      throw new Error(`Unknown validation type ${spec.type} for ${name}`);
  }
}

/**
 * @param {unknown} input
 * @param {Record<string, object>} shape
 * @param {{ partial?: boolean }} [options]
 */
export function validate(input, shape, { partial = false } = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('The request body must be a JSON object.');
  }
  const problems = [];
  const out = {};
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(shape, key)) problems.push({ field: key, message: 'is not a recognised field' });
  }
  for (const [name, spec] of Object.entries(shape)) {
    if (!Object.hasOwn(input, name) || input[name] === undefined) {
      if (spec.required && !partial) problems.push({ field: name, message: 'is required' });
      continue;
    }
    const value = checkField(name, spec, input[name], problems);
    if (value !== undefined) out[name] = value;
  }
  if (partial && problems.length === 0 && Object.keys(out).length === 0) {
    problems.push({ field: null, message: 'at least one field must be provided' });
  }
  if (problems.length) throw new ValidationError('The request is invalid.', problems);
  return out;
}
