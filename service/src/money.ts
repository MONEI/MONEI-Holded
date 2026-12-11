// Holded amounts are read with `X-Number-Format: dot` and `X-Decimals: 2`. String math keeps
// float drift out of the cents.
const holdedAmount = /^(-?)(\d+)(?:\.(\d{1,2}))?$/;

export function parseHoldedAmount(value: string): number {
  const match = holdedAmount.exec(value);
  if (!match) throw new RangeError("Expected a dot-decimal amount with at most two decimals");

  const [, sign, whole, fraction = ""] = match;
  const minor = Number(whole + fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(minor)) throw new RangeError("Amount is too large");
  return sign && minor ? -minor : minor;
}

export function formatHoldedAmount(minor: number): string {
  if (!Number.isSafeInteger(minor) || minor < 0) throw new RangeError("Invalid minor amount");
  const digits = String(minor).padStart(3, "0");
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}
