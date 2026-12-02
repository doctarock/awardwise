/**
 * Australian Business Number checksum validation (format only).
 *
 * Algorithm published by the Australian Business Register: subtract 1 from
 * the first digit, multiply each digit by its weighting factor, sum, and the
 * total must be divisible by 89. A valid checksum does not mean the ABN is
 * registered or active; that needs an ABN Lookup check (not yet integrated).
 */
const WEIGHTS = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];

/** Strip spaces; returns the 11-digit string or null if not 11 digits. */
export function normaliseAbn(value) {
  if (typeof value !== 'string') return null;
  const digits = value.replace(/\s+/g, '');
  return /^\d{11}$/.test(digits) ? digits : null;
}

export function isValidAbn(value) {
  const abn = normaliseAbn(value);
  if (!abn) return false;
  const digits = [...abn].map(Number);
  digits[0] -= 1;
  const sum = digits.reduce((acc, d, i) => acc + d * WEIGHTS[i], 0);
  return sum % 89 === 0;
}
