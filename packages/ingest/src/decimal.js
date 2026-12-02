/**
 * Exact decimal helpers for validation checks on money and percentages
 * (ADR-0004: never floating point). Values are decimal strings as stored in
 * the knowledgebase, e.g. "24.95", "24.9500", "125".
 *
 * These helpers support review heuristics only (how much did a rate move).
 * Legal calculations belong to the rules engine (Milestone 006).
 */

const DECIMAL = /^(\d+)(?:\.(\d+))?$/;
export const SCALE = 4;
const FACTOR = 10n ** BigInt(SCALE);

/** "24.95" → 249500n (scaled by 10^4). Throws on anything that is not a plain non-negative decimal with ≤ 4 places. */
export function toScaled(value) {
  const m = DECIMAL.exec(String(value));
  if (!m) throw new Error(`Not a decimal string: ${value}`);
  const frac = m[2] ?? '';
  if (frac.length > SCALE && /[1-9]/.test(frac.slice(SCALE))) throw new Error(`More than ${SCALE} decimal places: ${value}`);
  return BigInt(m[1]) * FACTOR + BigInt((frac.slice(0, SCALE) || '0').padEnd(SCALE, '0'));
}

/** Canonical form with exactly 4 decimal places: "24.95" → "24.9500". */
export function canonicalDecimal(value) {
  if (value === null || value === undefined) return null;
  return fromScaled(toScaled(value));
}

function fromScaled(n) {
  const neg = n < 0n;
  const abs = neg ? -n : n;
  return `${neg ? '-' : ''}${abs / FACTOR}.${(abs % FACTOR).toString().padStart(SCALE, '0')}`;
}

/** Signed difference to − from, as a canonical decimal string. */
export function difference(from, to) {
  return fromScaled(toScaled(to) - toScaled(from));
}

/**
 * Percentage change from → to, truncated toward zero to 2 decimal places
 * (e.g. "3.75", "-10.00"). null when `from` is zero.
 */
export function percentChange(from, to) {
  const a = toScaled(from);
  if (a === 0n) return null;
  const hundredths = ((toScaled(to) - a) * 10000n) / a; // percent × 100
  const neg = hundredths < 0n;
  const abs = neg ? -hundredths : hundredths;
  return `${neg ? '-' : ''}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
}

/** True when |to − from| is strictly more than `percent` % of `from` (exact; `percent` is a non-negative integer). */
export function exceedsPercent(from, to, percent) {
  const a = toScaled(from);
  const diff = toScaled(to) - a;
  const abs = diff < 0n ? -diff : diff;
  return abs * 100n > BigInt(percent) * a;
}

export function compareDecimal(a, b) {
  const x = toScaled(a);
  const y = toScaled(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
