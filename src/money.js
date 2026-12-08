// Currency exponents that differ from 2. MONEI amounts are integers in the minor unit.
const EXPONENTS = { JPY: 0, KRW: 0, CLP: 0, ISK: 0, HUF: 2, BHD: 3, JOD: 3, KWD: 3, OMR: 3, TND: 3 };

export const exponent = (currency) => EXPONENTS[String(currency).toUpperCase()] ?? 2;

/** "100.50" (Holded decimal string) -> 10050 (MONEI minor units) */
export function toMinor(decimal, currency) {
  const s = String(decimal ?? '').trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new Error(`Invalid decimal amount: "${decimal}"`);
  return Math.round(Number(s) * 10 ** exponent(currency));
}

/** 10050 (MONEI minor units) -> "100.50" (Holded decimal string, dot separator) */
export function toDecimal(minor, currency) {
  if (!Number.isInteger(minor)) throw new Error(`Invalid minor amount: "${minor}"`);
  const exp = exponent(currency);
  return (minor / 10 ** exp).toFixed(exp);
}
