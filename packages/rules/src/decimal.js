/**
 * Exact decimal arithmetic for pay calculations (ADR-0016).
 *
 * A value is { int: bigint, scale: number } meaning int / 10^scale. Addition,
 * subtraction and multiplication are exact (scales add). The only inexact
 * operation is division, and it always names the decimal places and the
 * rounding mode, so every rounding in a calculation is explicit and traced.
 * No floating point is used anywhere.
 */

export const ROUNDING_MODES = Object.freeze(['half_up', 'half_even', 'down', 'up']);
const DECIMAL = /^(-)?(\d{1,30})(?:\.(\d{1,30}))?$/;

export class DecimalError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DecimalError';
  }
}

/** Parse a decimal string ("24.95", "-3", "0.0750"). Numbers are refused: money is never a JS number. */
export function dec(value) {
  if (typeof value === 'bigint') return { int: value, scale: 0 };
  if (typeof value !== 'string') throw new DecimalError(`Not a decimal string: ${String(value)}`);
  const m = DECIMAL.exec(value);
  if (!m) throw new DecimalError(`Not a decimal string: ${value}`);
  const frac = m[3] ?? '';
  const int = BigInt(`${m[2]}${frac}`);
  return { int: m[1] ? -int : int, scale: frac.length };
}

/** An integer count (e.g. minutes). */
export const fromInt = (n) => {
  if (!Number.isSafeInteger(n)) throw new DecimalError(`Not a whole number: ${n}`);
  return { int: BigInt(n), scale: 0 };
};

const pow10 = (n) => 10n ** BigInt(n);
const align = (a, b) => {
  const s = Math.max(a.scale, b.scale);
  return [a.int * pow10(s - a.scale), b.int * pow10(s - b.scale), s];
};

export const add = (a, b) => { const [x, y, s] = align(a, b); return { int: x + y, scale: s }; };
export const sub = (a, b) => { const [x, y, s] = align(a, b); return { int: x - y, scale: s }; };
export const mul = (a, b) => ({ int: a.int * b.int, scale: a.scale + b.scale });
export const compare = (a, b) => { const [x, y] = align(a, b); return x < y ? -1 : x > y ? 1 : 0; };
export const isZero = (a) => a.int === 0n;
export const isNegative = (a) => a.int < 0n;
export const sum = (values) => values.reduce(add, { int: 0n, scale: 0 });

/** Round the exact quotient n / d (d > 0) to an integer with the given mode. */
function roundQuotient(n, d, mode) {
  if (d <= 0n) throw new DecimalError('Division by zero or by a negative divisor.');
  const neg = n < 0n;
  const abs = neg ? -n : n;
  let q = abs / d;
  const r = abs % d;
  if (r !== 0n) {
    const twice = r * 2n;
    switch (mode) {
      case 'down': break;
      case 'up': q += 1n; break;
      case 'half_up': if (twice >= d) q += 1n; break;
      case 'half_even': if (twice > d || (twice === d && q % 2n === 1n)) q += 1n; break;
      default: throw new DecimalError(`Unknown rounding mode: ${mode}`);
    }
  }
  return neg ? -q : q;
}

/** a / b rounded to `places` decimal places with `mode`. Exact up to that single rounding. */
export function divRound(a, b, places, mode) {
  if (!Number.isInteger(places) || places < 0 || places > 12) throw new DecimalError(`Invalid number of decimal places: ${places}`);
  if (!ROUNDING_MODES.includes(mode)) throw new DecimalError(`Unknown rounding mode: ${mode}`);
  if (b.int === 0n) throw new DecimalError('Division by zero.');
  // a/b * 10^places = a.int * 10^(b.scale + places) / (b.int * 10^a.scale)
  let n = a.int * pow10(b.scale + places);
  let d = b.int * pow10(a.scale);
  if (d < 0n) { n = -n; d = -d; }
  return { int: roundQuotient(n, d, mode), scale: places };
}

/** Round to `places` with `mode`. */
export const round = (a, places, mode) => divRound(a, { int: 1n, scale: 0 }, places, mode);

/** Exact string with exactly `places` decimals. Throws if that would lose digits (round first). */
export function toFixed(a, places) {
  if (a.scale > places) {
    const r = round(a, places, 'down');
    if (compare(r, a) !== 0) throw new DecimalError(`Value has more than ${places} decimal places; round it explicitly.`);
    return toFixed(r, places);
  }
  const int = a.int * pow10(places - a.scale);
  const neg = int < 0n;
  const abs = neg ? -int : int;
  if (places === 0) return `${neg ? '-' : ''}${abs}`;
  const s = abs.toString().padStart(places + 1, '0');
  return `${neg ? '-' : ''}${s.slice(0, -places)}.${s.slice(-places)}`;
}

/** Shortest exact string (trailing zeros removed), for traces. */
export function toPlain(a) {
  let { int, scale } = a;
  while (scale > 0 && int % 10n === 0n) { int /= 10n; scale -= 1; }
  return toFixed({ int, scale }, scale);
}
